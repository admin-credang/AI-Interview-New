import { useEffect, useState } from "react";

import { useAuth } from "../context/AuthContext";

/*
 * Filters / search that stay as each interviewer left them.
 * Saved in this browser per signed-in user and per page, so the next
 * visit (even after closing the browser) opens with the same filters.
 *
 *   const [filters, setFilter, resetFilters] =
 *     useRememberedFilters("reports", { q: "", interview: "all" });
 */
export default function useRememberedFilters(page, defaults) {
  const { user } = useAuth() || {};
  const owner = user?.id || user?.email || "anon";
  const storageKey = `filters:${owner}:${page}`;

  const read = () => {
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey) || "null");
      return saved && typeof saved === "object" ? { ...defaults, ...saved } : { ...defaults };
    } catch {
      return { ...defaults };
    }
  };

  const [filters, setFilters] = useState(read);

  // another user signed in on this browser -> load their own filters
  useEffect(() => {
    setFilters(read());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storageKey]);

  useEffect(() => {
    try {
      localStorage.setItem(storageKey, JSON.stringify(filters));
    } catch {
      /* storage full / private mode: filters still work for this visit */
    }
  }, [storageKey, filters]);

  const setFilter = (key, value) => setFilters((f) => ({ ...f, [key]: value }));
  const resetFilters = () => setFilters({ ...defaults });

  return [filters, setFilter, resetFilters];
}
