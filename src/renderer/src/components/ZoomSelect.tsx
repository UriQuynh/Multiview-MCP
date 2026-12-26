const STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.25, 1.5, 2]
const percent = (s: number) => `${Math.round(s * 100)}%`

interface Props {
  /** Scale the pane is shown at now. */
  scale: number
  /** Scale the user asked for (undefined = automatic). */
  chosen: number | undefined
  /** Larger than this does not fit in the window. */
  max: number
  onChange: (scale: number | null) => void
}

/** Size of one pane: automatic, or a percentage of the device's real size. */
export function ZoomSelect({ scale, chosen, max, onChange }: Props) {
  const steps = STEPS.filter((s) => s < max - 0.005)
  return (
    <select
      className={chosen ? 'zoom on' : 'zoom'}
      title="Size of this pane. Drag its right or bottom edge for any size; double-click the edge for automatic."
      value="now"
      onChange={(e) => onChange(e.target.value === 'auto' ? null : Number(e.target.value))}
    >
      <option value="now" hidden>
        {percent(scale)}
      </option>
      <option value="auto">Auto</option>
      {steps.map((s) => (
        <option key={s} value={s}>
          {percent(s)}
        </option>
      ))}
      <option value={max}>{percent(max)} (largest)</option>
    </select>
  )
}
