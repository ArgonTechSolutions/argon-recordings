// Run with Node 24, using the same typed catalog as the Vite build.
import assert from "node:assert/strict"
import { test } from "node:test"
import { es } from "../web/src/lib/es.ts"
import { resolveLocale } from "../web/src/lib/i18n.ts"

test("explicit language wins and automatic mode follows the first supported preference", () => {
  assert.equal(resolveLocale("en", ["es-PE"]), "en")
  assert.equal(resolveLocale("es", ["en-GB"]), "es")
  assert.equal(resolveLocale("auto", ["fr", "ES-419", "en"]), "es")
  assert.equal(resolveLocale("auto", ["en-US", "es-MX"]), "en")
  assert.equal(resolveLocale("auto", ["de", "es_PE"]), "es")
  assert.equal(resolveLocale("auto", ["de", "est"]), "en")
  assert.equal(resolveLocale("auto", []), "en")
})

test("all Spanish messages keep the English interpolation fields", () => {
  const fields = (text) => (text.match(/\{\w+\}/g) ?? []).sort()
  for (const [key, text] of Object.entries(es)) {
    assert.ok(text.trim(), key)
    assert.deepEqual(fields(text), fields(key), key)
  }
})
