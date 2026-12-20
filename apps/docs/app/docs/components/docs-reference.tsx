"use client"

import { useEffect, useState } from "react"

export function VariableFinder() {
  const [filter, setFilter] = useState("")
  const [variables, setVariables] = useState<string[]>([])
  const [status, setStatus] = useState("")
  useEffect(() => {
    const names = new Set<string>()
    for (const cell of document.querySelectorAll<HTMLElement>(
      "article tbody td:first-child code",
    )) {
      const name = cell.textContent.trim()
      if (!/^[A-Z][A-Z0-9_]+$/.test(name) || names.has(name)) continue
      names.add(name)
      cell.id = name
    }
    setVariables([...names].sort())
  }, [])
  const term = filter.trim().toUpperCase()
  const matches = variables.filter((name) => name.includes(term))
  return (
    <div className="not-prose docs-variables">
      <label className="text-sm" htmlFor="variable">
        Find an environment variable
      </label>
      <input
        className="mt-2 block w-full border border-fd-border p-3 font-mono text-sm"
        type="search"
        id="variable"
        placeholder="AUTH_SECRET"
        value={filter}
        onChange={(event) => {
          setFilter(event.currentTarget.value)
          setStatus("")
        }}
      />
      {term && (
        <div className="max-h-64 overflow-auto border border-t-0 border-fd-border">
          <div role="status" className="p-2 text-sm text-fd-muted-foreground">
            {status ||
              (matches.length ? matches.length + " found" : "No matches")}
          </div>
          {matches.map((name) => (
            <div
              key={name}
              className="flex items-center justify-between gap-2 border-t border-fd-border p-2 text-sm"
            >
              <a
                className="font-mono text-fd-primary [overflow-wrap:anywhere]"
                href={"#" + name}
              >
                {name}
              </a>
              <button
                className="p-2"
                aria-label={"Copy " + name}
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(name)
                    setStatus("Copied " + name)
                  } catch {
                    setStatus("Copy failed. Try again.")
                  }
                }}
              >
                Copy
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
