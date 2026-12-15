import { useState } from "react";
import { DialogHead } from "./DialogHead";

/** A one-field input dialog (WebViews don't reliably support window.prompt). */
export function PromptDialog({
  title,
  label,
  initial = "",
  suggestions = [],
  hint,
  okText = "OK",
  onOk,
  onCancel,
}: {
  title: string;
  label: string;
  initial?: string;
  suggestions?: string[];
  hint?: string;
  okText?: string;
  onOk: (value: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initial);
  return (
    <div className="modal-backdrop">
      <form
        className="modal narrow"
        onSubmit={(e) => {
          e.preventDefault();
          onOk(value.trim());
        }}
      >
        <DialogHead title={title} onClose={onCancel} />
        <div className="modal-body">
          <label className="field-label">{label}</label>
          <input
            className="full"
            autoFocus
            value={value}
            list={suggestions.length ? "prompt-suggestions" : undefined}
            onChange={(e) => setValue(e.target.value)}
            onFocus={(e) => e.target.select()}
          />
          {suggestions.length > 0 && (
            <datalist id="prompt-suggestions">
              {suggestions.map((s) => (
                <option key={s} value={s} />
              ))}
            </datalist>
          )}
          {hint && <p className="hint">{hint}</p>}
          <div className="modal-actions">
            <div className="spacer" />
            <button type="button" className="btn" onClick={onCancel}>Cancel</button>
            <button type="submit" className="btn primary">{okText}</button>
          </div>
        </div>
      </form>
    </div>
  );
}
