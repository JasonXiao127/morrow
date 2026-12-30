import "@fontsource/inter/latin-400.css";
import "@fontsource/inter/latin-500.css";
import "@fontsource/inter/latin-600.css";
import "@fontsource/newsreader/latin-400.css";
import "@fontsource/newsreader/latin-500.css";
import "@fontsource/newsreader/latin-400-italic.css";
import "@fontsource/newsreader/latin-500-italic.css";
import "@fontsource/jetbrains-mono/latin-400.css";
import "@fontsource/jetbrains-mono/latin-500.css";
import "sonner/dist/styles.css";
import "./index.css";

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { PersistQueryClientProvider } from "@tanstack/react-query-persist-client";
import { RouterProvider } from "@tanstack/react-router";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import {
  attachBootstrapPersistence,
  markQueryCacheRestored,
  persistOptions,
} from "@/lib/query-persistence";
import { queryClient } from "@/lib/query";
import { initInstallPrompt } from "@/lib/install";
import { registerServiceWorker } from "@/lib/pwa";
import { requestPersistentStorage } from "@/lib/storage";
import { router } from "@/router";

initInstallPrompt();
registerServiceWorker();
// Persist a merged bootstrap snapshot (debounced) whenever any
// bootstrap-feeding cache changes — including tasks-query-only updates
// from SSE refetches or other clients — not only on UI-mutation paths.
attachBootstrapPersistence(queryClient);
void requestPersistentStorage();
// Retry persistence when the app returns to the foreground — a return
// visit is engagement browsers reward, and persist() is silent. This also
// covers the first-outbox-enqueue case without coupling the outbox to it:
// queued work is durable in IndexedDB, and the next visible return (or
// install / push subscribe, see install.ts/push.ts) re-asks.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    void requestPersistentStorage();
  }
});

const rootElement = document.getElementById("root");
if (!rootElement) throw new Error("Morrow root element is missing");

createRoot(rootElement).render(
  <StrictMode>
    <ErrorBoundary>
      <PersistQueryClientProvider
        client={queryClient}
        persistOptions={persistOptions}
        onSuccess={markQueryCacheRestored}
        onError={() => {
          console.warn("[morrow] query cache restore failed");
          // A failed restore must release the router guard; the network path
          // still runs (and offline mode shows the honest connection state).
          markQueryCacheRestored();
        }}
      >
        <RouterProvider router={router} />
      </PersistQueryClientProvider>
    </ErrorBoundary>
  </StrictMode>,
);
