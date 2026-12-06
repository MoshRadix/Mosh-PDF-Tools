// Tiny external stores (toasts + Rust progress) usable from anywhere.
import { useSyncExternalStore } from "react";
import type { ProgressEvent } from "./ipc";

function createStore<T>(initial: T) {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => state,
    set(next: T | ((prev: T) => T)) {
      state = typeof next === "function" ? (next as (p: T) => T)(state) : next;
      listeners.forEach((l) => l());
    },
    subscribe(l: () => void) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  };
}

// --------------------------------------------------------------------------- toasts
export type ToastKind = "success" | "error" | "info";
export interface Toast {
  id: number;
  kind: ToastKind;
  title: string;
  message?: string;
  action?: { label: string; run: () => void };
}

const toastStore = createStore<Toast[]>([]);
let toastId = 0;

export function toast(kind: ToastKind, title: string, message?: string, action?: Toast["action"]) {
  const id = ++toastId;
  toastStore.set((list) => [...list.slice(-4), { id, kind, title, message, action }]);
  setTimeout(() => dismissToast(id), kind === "error" ? 7000 : 4500);
}

export function dismissToast(id: number) {
  toastStore.set((list) => list.filter((t) => t.id !== id));
}

export function useToasts() {
  return useSyncExternalStore(toastStore.subscribe, toastStore.get);
}

// --------------------------------------------------------------------------- busy / progress
export interface Busy {
  label: string;
  progress?: ProgressEvent;
  /** When true the global overlay is not shown (a modal shows progress inline). */
  inline?: boolean;
}

const busyStore = createStore<Busy | null>(null);

export const busy = {
  start(label: string, inline = false) {
    busyStore.set({ label, inline });
  },
  progress(p: ProgressEvent) {
    busyStore.set((b) => (b ? { ...b, progress: p } : b));
  },
  end() {
    busyStore.set(null);
  },
  get: busyStore.get,
};

export function useBusy() {
  return useSyncExternalStore(busyStore.subscribe, busyStore.get);
}

/** Runs `fn` while showing a spinner (overlay or inline). */
export async function withBusy<T>(label: string, fn: () => Promise<T>, inline = false): Promise<T> {
  busy.start(label, inline);
  try {
    return await fn();
  } finally {
    busy.end();
  }
}
