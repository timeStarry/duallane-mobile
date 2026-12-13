export function ToggleSwitch({
  checked, disabled, onChange, ariaLabel,
}: {
  checked: boolean;
  disabled?: boolean;
  onChange: (next: boolean) => void;
  ariaLabel: string;
}) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={ariaLabel}
      disabled={disabled} onClick={() => onChange(!checked)}
      className="grid size-11 shrink-0 place-items-center rounded-xl disabled:opacity-45">
      <span className={`relative h-6 w-11 rounded-full transition-colors ${
        checked ? "bg-accent" : "bg-muted"
      }`}>
        <span className={`absolute top-0.5 left-0.5 size-5 rounded-full shadow-xs transition-transform ${
          checked ? "translate-x-5 bg-on-accent" : "bg-surface"
        }`} />
      </span>
    </button>
  );
}
