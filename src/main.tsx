import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { loadSettings } from "./settings";

// Settings first, so tables open with the saved page size and the right theme.
loadSettings().finally(() =>
  ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
  ),
);
