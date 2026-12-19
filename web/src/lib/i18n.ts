import { useSyncExternalStore } from "react"
import { es } from "./es.ts"

export type Message = keyof typeof es
type Locale = "en" | "es"
type Preference = Locale | "auto"
type Values = Record<string, string | number | null | undefined>

const storageKey = "recordings:interface-language"

function preference(value: string | null): Preference {
  return value === "en" || value === "es" ? value : "auto"
}

export function resolveLocale(
  choice: Preference,
  languages: readonly string[]
): Locale {
  if (choice !== "auto") return choice
  for (const tag of languages) {
    const base = tag.toLowerCase().split(/[-_]/, 1)[0]
    if (base === "es" || base === "en") return base
  }
  return "en"
}

function readPreference(): Preference {
  try {
    return preference(localStorage.getItem(storageKey))
  } catch {
    return "auto"
  }
}

function translator(locale: Locale) {
  function t(message: Message, values?: Values): string {
    const text = locale === "es" ? es[message] : message
    if (!values) return text
    return text.replace(/\{(\w+)\}/g, (_, key) => String(values[key] ?? ""))
  }
  // Only use this for application-defined statuses and diagnostics. Never run
  // titles, transcript content or other user input through the catalog.
  function label(value: string) {
    return Object.hasOwn(es, value) ? t(value as Message) : value
  }
  function stage(value: string) {
    if (locale === "en") return value
    const reading = /^Reading transcript (\d+) of (\d+)$/.exec(value)
    if (reading)
      return t("Reading transcript {page} of {total}", {
        page: reading[1],
        total: reading[2],
      })
    const chunks = /^Chunks (\d+\/\d+)$/.exec(value)
    if (chunks) return t("Chunks {position}", { position: chunks[1] })
    const chunk = /^(.+) chunk (\d+\/\d+) · attempt (\d+)\/3( · \d+%)?$/.exec(
      value
    )
    if (chunk)
      return (
        t("{phase} chunk {position} · attempt {attempt}/3", {
          phase: label(chunk[1]),
          position: chunk[2],
          attempt: chunk[3],
        }) + (chunk[4] ?? "")
      )
    const media = /^(Screenshot|Video clip): (.+)$/.exec(value)
    if (media) {
      const detail = media[2]
        .split(" · ")
        .map((part) => {
          const size = /^(\d+) MB read$/.exec(part)
          return size ? t("{count} MB read", { count: size[1] }) : label(part)
        })
        .join(" · ")
      return t(
        media[1] === "Screenshot"
          ? "Screenshot: {stage}"
          : "Video clip: {stage}",
        { stage: detail }
      )
    }
    return label(value)
  }
  return Object.assign(t, { locale, label, stage })
}

const translators = { en: translator("en"), es: translator("es") }
const listeners = new Set<() => void>()
let choice = readPreference()

function snapshot() {
  const locales = [...(navigator.languages ?? []), navigator.language].filter(
    Boolean
  )
  const detected = resolveLocale("auto", locales)
  return {
    choice,
    detected,
    t: translators[choice === "auto" ? detected : choice],
  }
}
let current = snapshot()

function update() {
  current = snapshot()
  const { t } = current
  document.documentElement.lang = t.locale
  document.title = t(
    location.pathname.startsWith("/admin")
      ? "Argon Recordings · Administration"
      : "Argon Recordings — Find the moment"
  )
  document
    .querySelector('meta[name="description"]')
    ?.setAttribute(
      "content",
      t(
        "A private workspace for searchable recordings, transcripts, and visual references."
      )
    )
  listeners.forEach((notify) => notify())
}

export function setLanguage(value: string) {
  choice = preference(value)
  try {
    if (choice === "auto") localStorage.removeItem(storageKey)
    else localStorage.setItem(storageKey, choice)
  } catch {
    // A blocked storage area must not prevent switching in the current tab.
  }
  update()
}

if (typeof window !== "undefined") {
  window.addEventListener("languagechange", update)
  window.addEventListener("storage", (event) => {
    if (event.key !== storageKey && event.key !== null) return
    choice = readPreference()
    update()
  })
  update()
}

function subscribe(notify: () => void) {
  listeners.add(notify)
  return () => listeners.delete(notify)
}

export function useLanguage() {
  return useSyncExternalStore(subscribe, () => current)
}

export function useTranslation() {
  return useSyncExternalStore(subscribe, () => current.t)
}

// Non-React helpers and asynchronous callbacks use the current language.
export function translate(message: Message, values?: Values) {
  return current.t(message, values)
}

export function translateDetail(value: string) {
  return current.t.label(value)
}
