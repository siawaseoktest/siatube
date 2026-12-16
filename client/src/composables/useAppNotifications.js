import { onBeforeUnmount, ref } from "vue";
import { API_CONNECTION_FAILURE_EVENT } from "@/services/api/siatubeApi.js";

export function useAppNotifications(openSettingsModal) {
  const connectionFailurePrompt = ref(false);
  function handleApiConnectionFailure() {
    connectionFailurePrompt.value = true;
  }
  function openProxySettings() {
    connectionFailurePrompt.value = false;
    openSettingsModal();
  }
  window.addEventListener(API_CONNECTION_FAILURE_EVENT, handleApiConnectionFailure);
  onBeforeUnmount(() => {
    window.removeEventListener(API_CONNECTION_FAILURE_EVENT, handleApiConnectionFailure);
  });
  return { connectionFailurePrompt, openProxySettings };
}
