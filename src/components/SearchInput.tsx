"use client";

import { useState, useRef, useEffect, useCallback } from "react";
import { useRouter } from "next/navigation";

type SearchResult = {
  ticker:     string;
  name:       string;
  gicsSector: string | null;
  peerLabel:  string;
};

export default function SearchInput() {
  const [query,       setQuery]       = useState("");
  const [results,     setResults]     = useState<SearchResult[]>([]);
  const [loading,     setLoading]     = useState(false);
  const [hasError,    setHasError]    = useState(false);
  const [open,        setOpen]        = useState(false);
  const [selectedIdx, setSelectedIdx] = useState(-1);

  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef     = useRef<HTMLInputElement>(null);
  const debounceRef  = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortRef     = useRef<AbortController | null>(null);

  const router = useRouter();

  const closeDropdown = useCallback(() => {
    setOpen(false);
    setSelectedIdx(-1);
  }, []);

  const navigate = useCallback(
    (ticker: string) => {
      closeDropdown();
      setQuery("");
      setResults([]);
      router.push(`/equity/${ticker}`);
    },
    [router, closeDropdown],
  );

  const fetchResults = useCallback(async (q: string) => {
    // Cancel any in-flight request.
    if (abortRef.current) abortRef.current.abort();
    abortRef.current = new AbortController();

    setLoading(true);
    setHasError(false);

    try {
      const res = await fetch(
        `/api/equities/search?q=${encodeURIComponent(q)}&limit=8`,
        { signal: abortRef.current.signal },
      );
      if (!res.ok) throw new Error("non-ok");
      const data = (await res.json()) as SearchResult[];
      setResults(data);
      setOpen(true);
      setSelectedIdx(-1);
    } catch (err) {
      if ((err as Error).name === "AbortError") return; // superseded by newer query
      setHasError(true);
      setResults([]);
      setOpen(true);
    } finally {
      setLoading(false);
    }
  }, []);

  // Debounced search — fires 300 ms after the user stops typing.
  useEffect(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current);

    if (query.length < 2) {
      if (abortRef.current) abortRef.current.abort();
      setResults([]);
      setHasError(false);
      setOpen(false);
      return;
    }

    debounceRef.current = setTimeout(() => fetchResults(query), 300);

    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, [query, fetchResults]);

  // Close on click outside.
  useEffect(() => {
    function onMouseDown(e: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        closeDropdown();
      }
    }
    document.addEventListener("mousedown", onMouseDown);
    return () => document.removeEventListener("mousedown", onMouseDown);
  }, [closeDropdown]);

  function handleKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (!open) return;

    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSelectedIdx((i) => Math.min(i + 1, results.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSelectedIdx((i) => Math.max(i - 1, -1));
    } else if (e.key === "Enter") {
      if (selectedIdx >= 0 && results[selectedIdx]) {
        navigate(results[selectedIdx].ticker);
      }
    } else if (e.key === "Escape") {
      closeDropdown();
      inputRef.current?.blur();
    }
  }

  const showDropdown = open && query.length >= 2;

  return (
    <div ref={containerRef} className="relative">
      {/* ── Input pill ── */}
      <div className="relative flex items-center">
        {/* Search icon */}
        <svg
          viewBox="0 0 16 16"
          className="pointer-events-none absolute left-3 size-3.5 text-ink-muted"
          aria-hidden
        >
          <circle cx="7" cy="7" r="4.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
          <path d="M10.5 10.5L14 14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>

        <input
          ref={inputRef}
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={handleKeyDown}
          onFocus={() => {
            if (query.length >= 2 && (results.length > 0 || hasError)) setOpen(true);
          }}
          placeholder="Search a company…"
          autoComplete="off"
          spellCheck={false}
          aria-label="Search companies"
          aria-autocomplete="list"
          aria-expanded={showDropdown}
          aria-controls={showDropdown ? "search-results" : undefined}
          aria-activedescendant={
            showDropdown && selectedIdx >= 0
              ? `search-result-${selectedIdx}`
              : undefined
          }
          className={[
            "w-64 rounded-full border bg-surface-2 py-1.5 pl-8 pr-8 text-[13px]",
            "text-ink-strong placeholder:text-ink-muted",
            "transition-[border-color,background-color]",
            "focus:bg-surface focus:outline-none",
            open
              ? "border-brand-line"
              : "border-line hover:border-line-strong",
          ].join(" ")}
        />

        {/* Loading spinner */}
        {loading && (
          <span
            aria-hidden
            className="pointer-events-none absolute right-3 size-3.5 animate-spin rounded-full border-[1.5px] border-brand border-t-transparent"
          />
        )}
      </div>

      {/* ── Dropdown ── */}
      {showDropdown && (
        <div
          id="search-results"
          role="listbox"
          aria-label="Search results"
          className={[
            "absolute inset-x-0 top-[calc(100%+6px)] z-50",
            "overflow-hidden rounded-[var(--r-md)] border border-line",
            "bg-surface shadow-lg shadow-black/[0.06]",
          ].join(" ")}
        >
          {hasError ? (
            <p className="px-3 py-2.5 text-[13px] text-ink-muted">
              Search failed — try again
            </p>
          ) : results.length === 0 ? (
            <p className="px-3 py-2.5 text-[13px] text-ink-muted">
              No results for &ldquo;{query}&rdquo;
            </p>
          ) : (
            results.map((r, i) => (
              <button
                key={r.ticker}
                id={`search-result-${i}`}
                role="option"
                aria-selected={i === selectedIdx}
                onMouseDown={(e) => {
                  e.preventDefault(); // prevent input blur before navigate
                  navigate(r.ticker);
                }}
                onMouseEnter={() => setSelectedIdx(i)}
                className={[
                  "flex w-full cursor-pointer items-center gap-3 px-3 py-2",
                  "text-left transition-colors",
                  i === selectedIdx
                    ? "bg-brand-soft"
                    : "hover:bg-surface-2",
                ].join(" ")}
              >
                <span className="w-[3.25rem] shrink-0 text-[12px] font-semibold tracking-tight text-ink-strong tnum">
                  {r.ticker}
                </span>
                <span className="min-w-0 flex-1 truncate text-[13px] text-ink-soft">
                  {r.name}
                </span>
                {r.gicsSector && (
                  <span className="ml-1 shrink-0 text-[11px] text-ink-muted">
                    {r.gicsSector}
                  </span>
                )}
              </button>
            ))
          )}
        </div>
      )}
    </div>
  );
}
