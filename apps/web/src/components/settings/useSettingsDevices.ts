import { useEffect, useState } from "react";
import { isLocalhostOrigin } from "@/lib/push";
import {
  getPersistedSnapshotTimestamp,
  getSnapshotPersistStatus,
  getStoragePersistenceState,
  requestPersistentStorage,
  type SnapshotPersistStatus,
  type StoragePersistenceState,
} from "@/lib/storage";
import type { SettingsSection } from "./SettingsConfig";

export function useSettingsDevices({ section }: { section: SettingsSection }) {
  const [storageState, setStorageState] =
    useState<StoragePersistenceState | null>(null);
  const [snapshotPersistStatus, setSnapshotPersistStatus] =
    useState<SnapshotPersistStatus | null>(null);
  const [snapshotSavedAt, setSnapshotSavedAt] = useState<number | null>(null);

  // Refresh the offline-storage readout whenever Devices opens; the
  // persist() retry is silent (it never prompts) and protects the
  // IndexedDB outbox/bootstrap from eviction under storage pressure.
  useEffect(() => {
    if (section !== "devices") return;
    let cancelled = false;
    void (async () => {
      await requestPersistentStorage();
      const state = await getStoragePersistenceState();
      if (!cancelled) {
        setStorageState(state);
        setSnapshotPersistStatus(getSnapshotPersistStatus());
        setSnapshotSavedAt(getPersistedSnapshotTimestamp());
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [section]);
  const [isLocalhost] = useState(isLocalhostOrigin);

  return {
    storageState,
    snapshotPersistStatus,
    snapshotSavedAt,
    isLocalhost,
  };
}

export type SettingsDevicesState = ReturnType<typeof useSettingsDevices>;
