import ReactDOM from "react-dom/client";
import App from "./App";
import { installAbortSignalAny } from "./lib/abortable";
import "./styles.css";

installAbortSignalAny();
ReactDOM.createRoot(document.getElementById("root")!).render(
  <App />
);
