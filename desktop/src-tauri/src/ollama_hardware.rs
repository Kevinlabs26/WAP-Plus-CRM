use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use tauri::WebviewWindow;

const GIB: u64 = 1 << 30;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Model {
    id: String,
    size_gb: f64,
    ram_gi_b: u64,
    free_ram_gi_b: u64,
    vram_gi_b: u64,
    #[serde(default)]
    accelerated: bool,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Hardware {
    ram_bytes: Option<u64>,
    free_ram_bytes: Option<u64>,
    vram_bytes: Option<u64>,
    free_disk_bytes: Option<u64>,
    unified_memory: bool,
}

#[derive(Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum Fit {
    Accelerated,
    Cpu,
    Memory,
    Acceleration,
    Unknown,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ModelFit {
    id: String,
    fit: Fit,
    disk_bytes_needed: u64,
}

#[derive(Serialize)]
pub struct Report {
    hardware: Hardware,
    models: Vec<ModelFit>,
}

fn model_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    let registry = || {
        use windows_registry::{CURRENT_USER, LOCAL_MACHINE};
        [
            (CURRENT_USER, "Environment"),
            (
                LOCAL_MACHINE,
                "SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment",
            ),
        ]
        .into_iter()
        .find_map(|(hive, key)| hive.open(key).ok()?.get_string("OLLAMA_MODELS").ok())
        .filter(|path| !path.trim().is_empty())
        .map(PathBuf::from)
    };
    #[cfg(not(windows))]
    let registry = || None;
    std::env::var_os("OLLAMA_MODELS")
        .filter(|path| !path.is_empty())
        .map(PathBuf::from)
        .or_else(registry)
        .or_else(|| {
            let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })?;
            Some(PathBuf::from(home).join(".ollama").join("models"))
        })
}

fn fit(model: &Model, hardware: &Hardware) -> Fit {
    let (Some(total), Some(free)) = (hardware.ram_bytes, hardware.free_ram_bytes) else {
        return Fit::Unknown;
    };
    if hardware.unified_memory {
        let (minimum, available) = if model.accelerated {
            (48, 26)
        } else {
            (model.ram_gi_b, model.free_ram_gi_b)
        };
        return if total >= minimum * GIB && free >= available * GIB {
            Fit::Accelerated
        } else {
            Fit::Memory
        };
    }
    if hardware.vram_bytes.unwrap_or(0) >= model.vram_gi_b * GIB {
        let total_needed = if model.accelerated {
            model.ram_gi_b
        } else {
            16
        };
        let free_needed = if model.accelerated {
            model.free_ram_gi_b
        } else {
            model.free_ram_gi_b.saturating_sub(4).max(8)
        };
        return if total >= total_needed * GIB && free >= free_needed * GIB {
            Fit::Accelerated
        } else {
            Fit::Memory
        };
    }
    if model.accelerated {
        return if hardware.vram_bytes.is_some() {
            Fit::Acceleration
        } else {
            Fit::Unknown
        };
    }
    if total >= model.ram_gi_b * GIB && free >= model.free_ram_gi_b * GIB {
        Fit::Cpu
    } else {
        Fit::Memory
    }
}

fn inspect() -> Result<Report, String> {
    let mut hardware = platform_hardware();
    hardware.free_disk_bytes = model_dir().and_then(|dir| {
        if !dir.is_absolute() {
            return None;
        }
        free_disk(dir.ancestors().find(|path| path.is_dir())?)
    });
    let catalog: Vec<Model> =
        serde_json::from_str(include_str!("../../src/lib/ollamaCatalog.json"))
            .map_err(|error| error.to_string())?;
    let models = catalog
        .iter()
        .map(|model| ModelFit {
            id: model.id.clone(),
            fit: fit(model, &hardware),
            disk_bytes_needed: (model.size_gb * 1_000_000_000.0).ceil() as u64 + 3 * GIB,
        })
        .collect();
    Ok(Report { hardware, models })
}

pub fn check_download(id: &str) -> Result<(), String> {
    let report = inspect()?;
    let model = report
        .models
        .iter()
        .find(|model| model.id == id)
        .ok_or("Ollama model is outside the curated list")?;
    if !matches!(model.fit, Fit::Accelerated | Fit::Cpu) {
        return Err("Insufficient or unverified hardware for this local model".into());
    }
    if !report
        .hardware
        .free_disk_bytes
        .is_some_and(|free| free >= model.disk_bytes_needed)
    {
        return Err("Insufficient or unverified Ollama model disk space".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn ollama_hardware_report(window: WebviewWindow) -> Result<Report, String> {
    if window.label() != "main" {
        return Err("Invalid local Ollama request".into());
    }
    tauri::async_runtime::spawn_blocking(inspect)
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn ollama_open_model_folder(window: WebviewWindow) -> Result<bool, String> {
    if window.label() != "main" {
        return Err("Invalid local Ollama request".into());
    }
    tauri::async_runtime::spawn_blocking(|| {
        let Some(folder) = model_dir().filter(|dir| dir.is_absolute() && dir.is_dir()) else {
            return Ok(false);
        };
        crate::commands::open_directory(&folder).map_err(|error| error.to_string())?;
        Ok(true)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(windows)]
fn platform_hardware() -> Hardware {
    use windows::Win32::Graphics::Dxgi::{
        CreateDXGIFactory1, IDXGIFactory1, DXGI_ADAPTER_FLAG_SOFTWARE,
    };
    use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    let mut memory = MEMORYSTATUSEX {
        dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    let memory_ok = unsafe { GlobalMemoryStatusEx(&mut memory) } != 0;
    let vram = unsafe { CreateDXGIFactory1::<IDXGIFactory1>() }
        .ok()
        .map(|factory| {
            let mut dedicated = 0;
            for index in 0..32 {
                let Ok(adapter) = (unsafe { factory.EnumAdapters1(index) }) else {
                    break;
                };
                if let Ok(desc) = unsafe { adapter.GetDesc1() } {
                    if desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32 == 0
                        && matches!(desc.VendorId, 0x10de | 0x1002)
                    {
                        dedicated = dedicated.max(desc.DedicatedVideoMemory as u64);
                    }
                }
            }
            dedicated
        });
    Hardware {
        ram_bytes: memory_ok.then_some(memory.ullTotalPhys),
        free_ram_bytes: memory_ok.then_some(memory.ullAvailPhys),
        vram_bytes: vram,
        ..Hardware::default()
    }
}

#[cfg(windows)]
fn free_disk(path: &Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;
    let path: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut bytes = 0;
    let ok = unsafe {
        windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW(
            path.as_ptr(),
            &mut bytes,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    (ok != 0).then_some(bytes)
}

#[cfg(target_os = "macos")]
fn platform_hardware() -> Hardware {
    use std::process::Command;
    let ram = Command::new("/usr/sbin/sysctl")
        .args(["-n", "hw.memsize"])
        .output()
        .ok()
        .filter(|out| out.status.success())
        .and_then(|out| String::from_utf8(out.stdout).ok())
        .and_then(|out| out.trim().parse().ok());
    let free = Command::new("/usr/bin/vm_stat")
        .env("LC_ALL", "C")
        .output()
        .ok()
        .filter(|out| out.status.success())
        .and_then(|out| String::from_utf8(out.stdout).ok())
        .and_then(|out| macos_available_memory(&out));
    Hardware {
        ram_bytes: ram,
        free_ram_bytes: free,
        unified_memory: cfg!(target_arch = "aarch64"),
        ..Hardware::default()
    }
}

#[cfg(any(target_os = "macos", test))]
fn macos_available_memory(output: &str) -> Option<u64> {
    let page_size: u64 = output
        .lines()
        .next()?
        .split_whitespace()
        .find_map(|word| word.parse().ok())?;
    // vm_stat reports speculative pages separately from the free count it prints.
    let mut pages = 0u64;
    for label in ["Pages free:", "Pages inactive:", "Pages speculative:"] {
        let count = output
            .lines()
            .find_map(|line| line.strip_prefix(label))?
            .trim()
            .trim_end_matches('.')
            .parse::<u64>()
            .ok()?;
        pages = pages.checked_add(count)?;
    }
    pages.checked_mul(page_size)
}

#[cfg(target_os = "macos")]
fn free_disk(path: &Path) -> Option<u64> {
    let out = std::process::Command::new("/bin/df")
        .arg("-kP")
        .arg(path)
        .env("LC_ALL", "C")
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let stdout = String::from_utf8(out.stdout).ok()?;
    let kb = stdout
        .lines()
        .last()?
        .split_whitespace()
        .nth(3)?
        .parse::<u64>()
        .ok()?;
    Some(kb.saturating_mul(1024))
}

#[cfg(not(any(windows, target_os = "macos")))]
fn platform_hardware() -> Hardware {
    Hardware::default()
}

#[cfg(not(any(windows, target_os = "macos")))]
fn free_disk(_: &Path) -> Option<u64> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn macos_memory_uses_reported_page_size_and_requires_page_counts() {
        let pages = "Pages free: 10.\nPages inactive: 20.\nPages speculative: 5.\n";
        for size in [4096, 16384] {
            let output =
                format!("Mach Virtual Memory Statistics: (page size of {size} bytes)\n{pages}");
            assert_eq!(macos_available_memory(&output), Some(35 * size));
        }
        assert_eq!(
            macos_available_memory("Mach Virtual Memory Statistics: (page size of 16384 bytes)\n"),
            None
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_reads_native_memory_and_model_disk() {
        let Report { hardware, models } = inspect().expect("read Mac hardware and model catalog");
        let total = hardware.ram_bytes.expect("read Mac total memory");
        let available = hardware.free_ram_bytes.expect("read Mac available memory");
        assert!(total > 0 && available <= total);
        assert!(
            hardware.free_disk_bytes.is_some(),
            "read Mac model disk space"
        );
        assert_eq!(hardware.unified_memory, cfg!(target_arch = "aarch64"));
        assert!(!models.is_empty());
    }
}
