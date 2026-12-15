/** The title bar of a dialog: title on the left, X on the right. */
export function DialogHead({
  title,
  onClose,
  disabled,
  danger,
}: {
  title: string;
  onClose: () => void;
  /** Closing isn't possible right now (a task is running). */
  disabled?: boolean;
  danger?: boolean;
}) {
  return (
    <div className="modal-head">
      <h2 className={danger ? "danger-title" : undefined}>{title}</h2>
      <button type="button" className="modal-close" onClick={onClose} disabled={disabled} title="Close" aria-label="Close">
        <svg width="12" height="12" viewBox="0 0 12 12" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
          <path d="M1.5 1.5l9 9M10.5 1.5l-9 9" />
        </svg>
      </button>
    </div>
  );
}
