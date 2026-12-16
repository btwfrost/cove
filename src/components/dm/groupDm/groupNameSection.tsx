import { inputClass } from '../../ui';

type GroupNameSectionProps = {
  name: string;
  currentName: string;
  busy: string | null;
  onNameChange: (value: string) => void;
  onRename: () => void;
};

export function GroupNameSection({
  name,
  currentName,
  busy,
  onNameChange,
  onRename,
}: GroupNameSectionProps) {
  return (
    <div>
      <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-slate-500">
        Group name
      </label>
      <div className="flex gap-2">
        <input
          className={inputClass}
          value={name}
          onChange={(event) => onNameChange(event.target.value)}
          placeholder="Use the member names"
          aria-label="Group name"
          maxLength={100}
        />
        <button
          type="button"
          disabled={Boolean(busy) || currentName === name.trim()}
          onClick={onRename}
          className="shrink-0 rounded-[4px] bg-tide-400 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-tide-500 disabled:cursor-not-allowed disabled:opacity-50"
        >
          Save name
        </button>
      </div>
    </div>
  );
}
