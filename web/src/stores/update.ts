import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { api, type UpdateCheckResult } from '@/api';

const DISMISSED_KEY = 'tickbell-dismissed-update-version';
const SESSION_PROMPTED_KEY = 'tickbell-session-update-prompted';

export const useUpdateStore = defineStore('update', () => {
  const info = ref<UpdateCheckResult | null>(null);
  const checking = ref(false);
  const dialogOpen = ref(false);
  const dismissedVersion = ref<string>(localStorage.getItem(DISMISSED_KEY) ?? '');

  let inflight: Promise<UpdateCheckResult | null> | null = null;

  const hasVisibleUpdate = computed(() => Boolean(info.value?.supported && info.value.hasUpdate && info.value.latestVersion));

  async function check(force = false): Promise<UpdateCheckResult | null> {
    if (!force && info.value && !info.value.error) {
      return info.value;
    }
    if (inflight) return inflight;

    checking.value = true;
    inflight = api
      .checkUpdate(force)
      .then((res) => {
        info.value = res;
        if (res.supported && res.hasUpdate && res.latestVersion) {
          if (force) {
            dialogOpen.value = true;
          } else {
            const latest = res.latestVersion;
            const alreadyDismissed = dismissedVersion.value === latest;
            const alreadyPromptedThisSession = sessionStorage.getItem(SESSION_PROMPTED_KEY) === latest;
            if (!alreadyDismissed && !alreadyPromptedThisSession) {
              sessionStorage.setItem(SESSION_PROMPTED_KEY, latest);
              dialogOpen.value = true;
            }
          }
        }
        return res;
      })
      .catch(() => null)
      .finally(() => {
        checking.value = false;
        inflight = null;
      });

    return inflight;
  }

  function openDialog(): void {
    if (info.value?.supported && info.value.hasUpdate) {
      dialogOpen.value = true;
    }
  }

  function closeDialog(): void {
    dialogOpen.value = false;
  }

  function dismissCurrentVersion(): void {
    const latest = info.value?.latestVersion;
    if (latest) {
      dismissedVersion.value = latest;
      localStorage.setItem(DISMISSED_KEY, latest);
    }
    dialogOpen.value = false;
  }

  function reset(): void {
    info.value = null;
    dialogOpen.value = false;
  }

  return {
    info,
    checking,
    dialogOpen,
    hasVisibleUpdate,
    check,
    openDialog,
    closeDialog,
    dismissCurrentVersion,
    reset,
  };
});
