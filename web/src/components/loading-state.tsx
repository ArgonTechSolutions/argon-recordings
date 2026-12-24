import { LoaderCircle } from "lucide-react"

export function LoadingState({
  label,
  rows = 3,
}: {
  label: string
  rows?: number
}) {
  return (
    <div className="loading-preview" role="status">
      <span className="work-status">
        <LoaderCircle className="spin" aria-hidden />
        {label}
      </span>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} aria-hidden className="placeholder-row" />
      ))}
    </div>
  )
}
