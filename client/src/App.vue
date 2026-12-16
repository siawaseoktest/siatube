<template>
  <HeaderSearch
    :class="{ 'watch-header': route.path === '/watch' }"
    @search="onSearch"
    @toggle-dark-mode="toggleDarkMode"
    @toggle-sidebar="handleToggleSidebar"
    :sidebar-open="sidebarOpen"
  />
  <Sidebar :open="sidebarOpen" :is-watch-page="route.path === '/watch'" />
  <main class="app-content" :class="{ 'sidebar-closed': !sidebarOpen, 'watch-page': route.path === '/watch' }">
    <div
      v-if="connectionFailurePrompt"
      class="proxy-connection-prompt"
      role="alert"
    >
      <div class="proxy-connection-message">
        <strong>API通信がブロックされている可能性が高いです</strong>
        <p>接続確認用のJSONを取得できませんでした。ネットワークでフィルタリングされている場合は、プロキシを設定してください。</p>
      </div>
      <div class="proxy-connection-actions">
        <button type="button" class="open-proxy-settings" @click="openProxySettings">
          プロキシ設定を開く
        </button>
        <button
          type="button"
          class="dismiss-proxy-prompt"
          aria-label="プロキシ設定の案内を閉じる"
          @click="connectionFailurePrompt = false"
        >
          ✕
        </button>
      </div>
    </div>
    <router-view />
    <WatchFooter v-if="route.path === '/watch'" />
  </main>
  <SettingsView />
</template>

<script setup>
import { onMounted } from "vue";
import { useRoute, useRouter } from "vue-router";
import HeaderSearch from "@/components/layout/HeaderSearch.vue";
import Sidebar from "@/components/layout/Sidebar.vue";
import WatchFooter from "@/components/layout/WatchFooter.vue";
import SettingsView from "@/views/SettingsView.vue";
import { useAppNotifications } from "@/composables/useAppNotifications.js";
import { useSettingsModal } from "@/composables/useSettingsModal.js";
import { useSidebar } from "@/composables/useSidebar.js";
import {
  loadDisplayMode,
  computeIsDarkFromMode,
} from "@/services/storage/settingsManager.js";

const route = useRoute();
const router = useRouter();
const { sidebarOpen, handleToggleSidebar } = useSidebar(route);
const { openSettingsModal } = useSettingsModal();
const {
  connectionFailurePrompt,
  openProxySettings,
} = useAppNotifications(openSettingsModal);

function onSearch(keyword) {
  if (!keyword || !keyword.trim()) return;
  router.push({ path: "/search", query: { q: keyword.trim() } });
}

function toggleDarkMode(isDarkMode) {
  document.documentElement.classList.toggle("dark-mode", isDarkMode);
  // Keep the legacy preference in sync with the header control.
  try {
    localStorage.setItem("darkMode", isDarkMode ? "true" : "false");
  } catch {}
}

onMounted(() => {
  try {
    document.documentElement.classList.toggle(
      "dark-mode",
      computeIsDarkFromMode(loadDisplayMode()),
    );
  } catch (error) {
    console.warn("Failed to apply the saved display mode", error);
  }
});
</script>

<style>
#app {
  padding-top: 52px;
  box-sizing: border-box;
  /* Clip at the viewport edge so the video glow reaches beneath navigation. */
  overflow-x: clip;
}

.app-content {
  margin-left: 250px;
  transition: margin-left 0.3s ease;
}

.proxy-connection-prompt {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  margin: 14px 16px;
  padding: 18px 20px;
  border: 2px solid #d97706;
  border-left-width: 7px;
  border-radius: 8px;
  color: var(--text-primary);
  background: #fff7ed;
  box-shadow: 0 4px 16px rgba(217, 119, 6, 0.2);
}

.proxy-connection-message strong {
  display: flex;
  align-items: center;
  gap: 9px;
  color: #9a3412;
  font-size: clamp(1.15rem, 2vw, 1.45rem);
  line-height: 1.35;
}

.proxy-connection-message strong::before {
  flex: 0 0 auto;
  content: "⚠️";
  font-size: 1.35em;
}

.proxy-connection-prompt p {
  margin: 8px 0 0;
  font-size: 0.96rem;
  line-height: 1.55;
}

.proxy-connection-actions {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 8px;
}

.open-proxy-settings,
.dismiss-proxy-prompt {
  border: none;
  border-radius: 5px;
  font: inherit;
  cursor: pointer;
}

.open-proxy-settings {
  padding: 11px 16px;
  color: var(--on-accent);
  background: var(--accent-color);
  font-weight: 600;
}

html.dark-mode .proxy-connection-prompt {
  border-color: #fb923c;
  background: #431b0b;
  box-shadow: 0 4px 18px rgba(251, 146, 60, 0.18);
}

html.dark-mode .proxy-connection-message strong {
  color: #fdba74;
}

.dismiss-proxy-prompt {
  padding: 7px 9px;
  color: var(--text-primary);
  background: transparent;
}

.open-proxy-settings:focus-visible,
.dismiss-proxy-prompt:focus-visible {
  outline: 2px solid var(--accent-color);
  outline-offset: 2px;
}

@media (max-width: 600px) {
  .proxy-connection-prompt {
    align-items: flex-start;
    flex-direction: column;
  }

  .proxy-connection-actions {
    width: 100%;
  }

  .open-proxy-settings {
    flex: 1;
  }
}

@media (min-width: 1315px) {
  .app-content {
    margin-left: 250px;
  }

  .app-content.sidebar-closed {
    margin-left: 70px;
  }
}
@media (min-width: 790px) and (max-width: 1314px) {
  /* Default to open width unless the sidebar is explicitly closed */
  .app-content {
    margin-left: 250px;
  }

  .app-content.sidebar-closed {
    margin-left: 70px;
  }
}

.app-content.watch-page {
  margin-left: 250px;
}

.app-content.watch-page.sidebar-closed {
  margin-left: 70px;
}

@media not all and (min-width: 1000px) {
  .app-content.watch-page,
  .app-content.watch-page.sidebar-closed {
    margin-left: 0;
  }
}

@media (max-width: 789px) {
  .app-content {
    margin-left: 0;
  }
}

@media (max-width: 789px) {
  #app { padding-top: 64px; padding-bottom: calc(76px + env(safe-area-inset-bottom, 0px)); }
  .app-content { min-width: 0; }
}

</style>
