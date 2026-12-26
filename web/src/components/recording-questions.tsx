import { useState } from "react"
import { useMutation, useQuery } from "@tanstack/react-query"
import { ArrowUp, ChevronDown, LoaderCircle } from "lucide-react"
import { request } from "@/lib/api"
import { useTranslation } from "@/lib/i18n"
import type { components } from "@/lib/schema"
import { Button } from "@/components/ui/button"

type Providers = components["schemas"]["QuestionProviders"]
type Question = components["schemas"]["Question"]
type Answer = components["schemas"]["QuestionAnswer"]

export function RecordingQuestions({
  recordingId,
  visible,
  seek,
  stamp,
}: {
  recordingId: string
  visible: boolean
  seek: (at: number) => void
  stamp: (at: number) => string
}) {
  const t = useTranslation()
  const path = `/api/recordings/${recordingId}/questions`
  const [provider, setProvider] = useState<Question["provider"]>()
  const [text, setText] = useState("")
  const [history, setHistory] = useState<
    { question: string; result: Answer }[]
  >([])
  const options = useQuery({
    queryKey: ["question-providers", recordingId],
    queryFn: () => request<Providers>(path),
    enabled: visible,
  })
  const selected =
    provider ??
    (options.data?.local && !options.data.openai ? "local" : "openai")
  const ask = useMutation({
    mutationFn: (body: Question) =>
      request<Answer>(path, { method: "POST", body: JSON.stringify(body) }),
    retry: false,
    onSuccess: (result, body) => {
      setHistory((previous) =>
        [{ question: body.question, result }, ...previous].slice(0, 10)
      )
      setText("")
    },
  })
  const enabled = options.data?.[selected]
  const ready = enabled && !ask.isPending && !!text.trim()
  return (
    <section
      hidden={!visible}
      id="recording-questions-view"
      role="tabpanel"
      aria-labelledby="questions-tab"
      className="recording-questions"
    >
      <form
        onSubmit={(e) => {
          e.preventDefault()
          if (ready) ask.mutate({ question: text.trim(), provider: selected })
        }}
      >
        <textarea
          aria-label={t("Question about this recording")}
          placeholder={t("What would you like to know about this recording?")}
          rows={3}
          value={text}
          maxLength={300}
          disabled={ask.isPending}
          onChange={(e) => setText(e.target.value)}
        />
        <div>
          <div className="question-provider">
            <select
              aria-label={t("Answer with")}
              value={selected}
              disabled={ask.isPending || !options.data}
              onChange={(e) =>
                setProvider(e.target.value as Question["provider"])
              }
            >
              <option value="openai" disabled={!options.data?.openai}>
                OpenAI
              </option>
              <option value="local" disabled={!options.data?.local}>
                {t("Local model")}
              </option>
            </select>
            <ChevronDown size={15} aria-hidden="true" />
          </div>
          <Button type="submit" disabled={!ready}>
            {ask.isPending ? (
              <LoaderCircle className="animate-spin" />
            ) : (
              <ArrowUp />
            )}
            {ask.isPending ? t("Searching…") : t("Ask")}
          </Button>
        </div>
      </form>
      {options.data && (
        <p className="question-note">
          {!enabled
            ? t("The selected model is unavailable")
            : selected === "local"
              ? t("Your question and excerpts go to the local model.")
              : t(
                  "OpenAI receives your question and transcript excerpts. Charges apply."
                )}
        </p>
      )}
      {(options.error || ask.error) && (
        <p role="alert">{(options.error || ask.error)?.message}</p>
      )}
      <div aria-live="polite" aria-relevant="additions">
        {history.map(({ question, result }, i) => (
          <article key={i}>
            <h3>{question}</h3>
            <p>
              {result.answer ||
                t("I couldn’t find enough evidence in this recording.")}
            </p>
            {result.sources.map((source, index) => (
              <button
                className="question-source"
                key={index}
                onClick={() => seek(source.start)}
              >
                <strong>{stamp(source.start)}</strong>
                <span>
                  {source.speakers.length > 0 && (
                    <b>
                      {source.speakers
                        .map((label) => {
                          const match = /^Speaker (\d+)$/.exec(label)
                          return match
                            ? t("Speaker {number}", { number: match[1] })
                            : label
                        })
                        .join(" / ")}{" "}
                      ·{" "}
                    </b>
                  )}
                  {source.text}
                </span>
              </button>
            ))}
          </article>
        ))}
      </div>
    </section>
  )
}
