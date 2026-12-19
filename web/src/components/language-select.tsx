import { Languages } from "lucide-react"
import { setLanguage, useLanguage } from "@/lib/i18n"
import { ValueSelect } from "./value-select"

export function LanguageSelect() {
  const { choice, detected, t } = useLanguage()
  return (
    <div className="language-select">
      <Languages size={16} aria-hidden="true" />
      <ValueSelect
        label={t("Interface language")}
        value={choice}
        onChange={setLanguage}
        items={[
          {
            value: "auto",
            label: t("Automatic ({language})", {
              language: detected === "es" ? "Español" : "English",
            }),
          },
          { value: "es", label: "Español" },
          { value: "en", label: "English" },
        ]}
      />
    </div>
  )
}
