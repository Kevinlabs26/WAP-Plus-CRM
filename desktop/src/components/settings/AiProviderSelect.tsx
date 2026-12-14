import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { Check, ChevronDown, FlaskConical, Plug } from "lucide-react";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import type { AppSettings } from "@/store/appStore";
import openai from "@/assets/ai-providers/openai.svg";
import groq from "@/assets/ai-providers/groq.svg";
import openrouter from "@/assets/ai-providers/openrouter.svg";
import gemini from "@/assets/ai-providers/gemini-color.svg";
import vertex from "@/assets/ai-providers/vertexai-color.svg";
import muse from "@/assets/ai-providers/muse-color.svg";
import ollama from "@/assets/ai-providers/ollama.svg";

type Provider = AppSettings["aiProvider"];

const icons = { openai, groq, openrouter, gemini, vertex, muse, ollama };

function ProviderIcon({ provider }: { provider: Provider }) {
  const iconClass = "h-[17px] w-[17px]";
  return (
    <span aria-hidden="true" className="grid h-7 w-7 shrink-0 place-items-center rounded-md bg-[var(--app-surface-2)]">
      {provider === "mock" ? <FlaskConical className={cn(iconClass, "text-[var(--app-brand)]")} />
        : provider === "custom" ? <Plug className={iconClass} />
        : <img className={cn(iconClass, (provider === "openai" || provider === "openrouter" || provider === "ollama") &&
            "invert [:root[data-theme=light]_&]:invert-0")} src={icons[provider]} alt="" />}
    </span>
  );
}

export function AiProviderSelect({ value, allowMuse, onChange }: {
  value: Provider;
  allowMuse: boolean;
  onChange: (provider: Provider) => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const search = useRef({ text: "", time: 0 });
  const [active, setActive] = useState<number | null>(null);
  const [placement, setPlacement] = useState({ above: false, height: 384 });
  const open = active !== null;

  const options: { provider: Provider; label: string }[] = [
    { provider: "mock", label: t("settingsAi.provider.mock") },
    { provider: "openai", label: "OpenAI" },
    { provider: "groq", label: "Groq" },
    { provider: "openrouter", label: "OpenRouter" },
    { provider: "gemini", label: "Gemini" },
    { provider: "vertex", label: "Gemini Vertex AI" },
    ...(allowMuse ? [{ provider: "muse" as const, label: `Muse · ${t("muse.web")}` }] : []),
    { provider: "custom", label: t("settingsAi.provider.custom") },
    { provider: "ollama", label: t("settingsAi.provider.ollama") },
  ];
  const selected = Math.max(0, options.findIndex(option => option.provider === value));
  const current = options[selected];
  const listId = `${id}-options`;

  function close() {
    search.current = { text: "", time: 0 };
    setActive(null);
  }

  function moveTo(index: number) {
    if (!open && trigger.current) {
      const box = trigger.current.getBoundingClientRect();
      const boundary = root.current?.closest(".overflow-y-auto")?.getBoundingClientRect();
      const above = box.top - Math.max(0, boundary?.top ?? 0) - 8;
      const below = Math.min(window.innerHeight, boundary?.bottom ?? window.innerHeight) - box.bottom - 8;
      const showAbove = below < options.length * 34 + 10 && above > below;
      setPlacement({ above: showAbove, height: Math.min(384, Math.max(40, showAbove ? above : below)) });
    }
    setActive(index);
  }

  useEffect(() => {
    if (!open) return;
    const onOutside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) close();
    };
    document.addEventListener("pointerdown", onOutside);
    return () => document.removeEventListener("pointerdown", onOutside);
  }, [open]);

  useEffect(() => {
    if (active !== null) document.getElementById(`${listId}-${active}`)?.scrollIntoView({ block: "nearest" });
  }, [active, listId]);

  function choose(index: number) {
    close();
    const provider = options[index]?.provider;
    if (provider && provider !== value) onChange(provider);
  }

  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    const { key } = event;
    if (key === "Escape" && open) {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if ((key === "Enter" || key === " ") && active !== null) {
      event.preventDefault();
      choose(active);
    } else if (key === "ArrowDown" || key === "ArrowUp") {
      event.preventDefault();
      moveTo(active === null ? selected : Math.max(0, Math.min(options.length - 1, active + (key === "ArrowDown" ? 1 : -1))));
    } else if (key === "Home" || key === "End") {
      event.preventDefault();
      moveTo(key === "Home" ? 0 : options.length - 1);
    } else if (key.length === 1 && key !== " " && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const now = Date.now();
      const character = key.toLocaleLowerCase();
      const previous = now - search.current.time < 500 ? search.current.text : "";
      const text = previous === character ? character : previous + character;
      search.current = { text, time: now };
      const start = (active ?? selected) + (text.length === 1 ? 1 : 0);
      for (let offset = 0; offset < options.length; offset++) {
        const index = (start + offset) % options.length;
        if (!options[index].label.toLocaleLowerCase().startsWith(text)) continue;
        event.preventDefault();
        moveTo(index);
        break;
      }
    }
  }

  return (
    <div ref={root} className="col-span-2 min-w-0">
      <label id={`${id}-label`} htmlFor={id} className="block text-2xs text-zinc-500">{t("settingsAi.provider")}</label>
      <div className="relative mt-1">
        <button ref={trigger} id={id} type="button" role="combobox" aria-labelledby={`${id}-label`} aria-expanded={open}
          aria-controls={open ? listId : undefined} aria-activedescendant={active === null ? undefined : `${listId}-${active}`}
          className="ui-control flex w-full items-center gap-2.5 px-2.5 py-1.5 text-left text-[13px]"
          onClick={event => { event.currentTarget.focus(); if (open) close(); else moveTo(selected); }} onKeyDown={onKeyDown} onBlur={close}>
          <ProviderIcon provider={current.provider} />
          <span className="min-w-0 flex-1 truncate">{current.label}</span>
          <ChevronDown aria-hidden="true" className={cn("h-4 w-4 shrink-0 text-zinc-500 transition-transform", open && "rotate-180")} />
        </button>
        {open && (
          <div id={listId} role="listbox" aria-labelledby={`${id}-label`}
            style={{ maxHeight: placement.height }}
            className={cn("absolute inset-x-0 z-20 overflow-y-auto rounded-lg border border-[var(--app-border-strong)] bg-[var(--app-surface)] p-1 text-[13px] text-[var(--app-text)] shadow-lg",
              placement.above ? "bottom-full mb-1" : "top-full mt-1")}>
            {options.map(({ provider, label }, index) => (
              <div key={provider} id={`${listId}-${index}`} role="option" aria-selected={index === selected}
                onMouseDown={event => event.preventDefault()} onClick={() => choose(index)}
                className={cn("flex cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-[3px] hover:bg-[var(--app-surface-2)]",
                  index === active && "bg-[var(--app-surface-2)]", index === selected && "font-medium")}>
                <ProviderIcon provider={provider} />
                <span className="min-w-0 flex-1">{label}</span>
                {index === selected && <Check aria-hidden="true" className="h-4 w-4 shrink-0 text-[var(--app-brand)]" />}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
