import { useEffect, useRef } from "react";

/**
 * Commands the menu bar can run in the active tab. A tab registers a getter
 * while it is active; the menu calls it when opened, so enabled states are
 * always current. A missing entry means "not available here" (greyed out).
 */
export type CommandId =
  | "save"
  | "refresh"
  | "openFile"
  | "saveAs"
  | "runQuery"
  | "addRow"
  | "deleteRows"
  | "postRow"
  | "discardRow"
  | "setNull"
  | "setEmpty"
  | "setDefault"
  | "generateUuid"
  | "pickDate"
  | "filterSort"
  | "cellEditor"
  | "designTable";

export type Commands = Partial<Record<CommandId, () => void>>;

const providers = new Set<{ current: () => Commands }>();

export function availableCommands(): Commands {
  const all: Commands = {};
  providers.forEach((p) => Object.assign(all, p.current()));
  return all;
}

export function runCommand(id: CommandId): boolean {
  const fn = availableCommands()[id];
  fn?.();
  return !!fn;
}

/** Offers `get()`'s commands to the menu bar while `active` is true. */
export function useCommands(active: boolean, get: () => Commands) {
  const ref = useRef(get);
  ref.current = get;
  useEffect(() => {
    if (!active) return;
    providers.add(ref);
    return () => {
      providers.delete(ref);
    };
  }, [active]);
}
