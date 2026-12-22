'use client';

export function RowNumbersToggle({
  checked,
  onChange,
}: {
  checked: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <label className="flex cursor-pointer items-center gap-2 text-[13px]">
      <input
        type="checkbox"
        className="size-4 accent-teal-700"
        data-testid="row-numbers-toggle"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
      />
      Row numbers
    </label>
  );
}
