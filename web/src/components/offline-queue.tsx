import { useState } from "react"
import { useTranslation } from "@/lib/i18n"

// Consent belongs to one operation and expires when connectivity returns.
export function useOfflineQueue(scope: File | string | null) {
  const [permission, setPermission] = useState({ scope, checked: false })
  if (scope !== permission.scope) setPermission({ scope, checked: false })
  return {
    checked: scope !== null && scope === permission.scope && permission.checked,
    onChange: (checked: boolean) => setPermission({ scope, checked }),
  }
}

export function OfflineQueue({
  checked, onChange, disabled,
}: {
  checked: boolean
  onChange: (checked: boolean) => void
  disabled?: boolean
}) {
  const t = useTranslation()
  return (
    <label className="offline-queue">
      <input type="checkbox" checked={checked} disabled={disabled}
        onChange={(event) => onChange(event.target.checked)} />
      <span>{t("Queue for self-hosted transcription")}
        <small>{t("No worker is online. Transcription will start when one connects.")}</small>
      </span>
    </label>
  )
}
