import { Check, LoaderCircle, X, type LucideIcon } from "lucide-react"
import { useEffect, useRef, useState, type ComponentProps } from "react"
import { useTranslation } from "@/lib/i18n"
import { Button } from "./button"
import "./promise-button.css"

type Phase = "idle" | "pending" | "success" | "error"

type Props<T> = Pick<
  ComponentProps<typeof Button>,
  "size" | "variant" | "disabled" | "aria-label"
> & {
  className?: string
  icon: LucideIcon
  label: string
  pendingLabel?: string
  successIcon?: LucideIcon
  errorIcon?: LucideIcon
  successLabel?: string
  errorLabel?: string
  action: () => Promise<T>
  onSuccess?: (result: T) => void
  onError?: (error: unknown) => void
  onBusyChange?: (busy: boolean) => void
}

export function PromiseButton<T>({
  icon,
  label,
  pendingLabel,
  successIcon = Check,
  errorIcon = X,
  successLabel,
  errorLabel,
  action,
  onSuccess,
  onError,
  onBusyChange,
  disabled,
  className = "",
  ...props
}: Props<T>) {
  const t = useTranslation()
  const [phase, setPhase] = useState<Phase>("idle")
  const locked = useRef(false)
  const timer = useRef<number | undefined>(undefined)
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      window.clearTimeout(timer.current)
    }
  }, [])

  async function run() {
    if (locked.current || disabled) return
    window.clearTimeout(timer.current)
    locked.current = true
    setPhase("pending")
    onBusyChange?.(true)
    let result: T
    try {
      result = await action()
    } catch (error) {
      if (!mounted.current) return
      locked.current = false
      setPhase("error")
      onBusyChange?.(false)
      timer.current = window.setTimeout(() => setPhase("idle"), 1250)
      onError?.(error)
      return
    }
    if (!mounted.current) return
    setPhase("success")
    // Keep the confirmation visible before the caller advances or closes a dialog.
    timer.current = window.setTimeout(() => {
      locked.current = false
      setPhase("idle")
      onBusyChange?.(false)
      onSuccess?.(result)
    }, 600)
  }

  const faces: [Phase, LucideIcon, string?][] = [
    ["idle", icon, label],
    ["pending", LoaderCircle, pendingLabel],
    ["success", successIcon, successLabel],
    ["error", errorIcon, errorLabel],
  ]
  const status = {
    idle: "",
    pending: pendingLabel ?? t("Loading…"),
    success: successLabel ?? t("Done"),
    error: errorLabel ?? t("Something went wrong"),
  }
  return (
    <>
      <Button
        type="button"
        aria-label={label}
        {...props}
        className={"promise-button " + className}
        data-phase={phase}
        disabled={disabled || phase === "pending" || phase === "success"}
        aria-busy={phase === "pending"}
        onClick={run}
      >
        <span className="promise-faces" aria-hidden="true">
          {faces.map(([key, Icon, text]) => (
            <span
              key={key}
              className="promise-face"
              data-active={key === phase}
            >
              <Icon
                className={key === "pending" ? "promise-spinner" : undefined}
              />
              {text && <span>{text}</span>}
            </span>
          ))}
        </span>
      </Button>
      <span role="status" className="sr-only">
        {status[phase]}
      </span>
    </>
  )
}
