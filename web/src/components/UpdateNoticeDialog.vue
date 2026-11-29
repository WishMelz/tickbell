<script setup lang="ts">
import { computed } from 'vue';
import { GITHUB_REPO_URL } from '@/constants/project';
import { notifyError, notifySuccess, useResponsive } from '@/composables/useResponsive';
import { icons } from '@/icons';
import { useUpdateStore } from '@/stores/update';
import { formatInstant } from '@/utils/time';

const DOCKER_UPGRADE_CMD = 'docker compose pull && docker compose up -d';

const { isMobile } = useResponsive();
const update = useUpdateStore();

const info = computed(() => update.info);
const releaseUrl = computed(() => info.value?.releaseUrl || `${GITHUB_REPO_URL}/releases`);

async function copyUpgradeCmd(): Promise<void> {
  try {
    await navigator.clipboard.writeText(DOCKER_UPGRADE_CMD);
    notifySuccess('已复制 Docker 升级命令');
  } catch {
    notifyError('复制失败，请手动选中复制');
  }
}
</script>

<template>
  <q-dialog
    :model-value="update.dialogOpen"
    :position="isMobile ? 'bottom' : 'standard'"
    @update:model-value="(val) => !val && update.closeDialog()"
  >
    <q-card v-if="info" class="update-card">
      <q-card-section class="update-head">
        <div class="update-badge">
          <q-icon :name="icons.upgrade" size="22px" />
        </div>
        <div class="col">
          <div class="update-title">发现新版本</div>
          <div class="text-caption text-muted">TickBell 已发布新的正式版本，建议及时更新</div>
        </div>
        <q-btn flat round dense :icon="icons.close" aria-label="关闭" @click="update.closeDialog()" />
      </q-card-section>

      <q-card-section class="q-pt-none q-pb-sm">
        <div class="version-bar">
          <span class="ver-pill ver-pill--current">当前 v{{ info.currentVersion }}</span>
          <span class="ver-arrow text-muted">→</span>
          <span class="ver-pill ver-pill--latest">最新 v{{ info.latestVersion }}</span>
          <q-space />
          <span v-if="info.publishedAt" class="text-caption text-faint">
            {{ formatInstant(info.publishedAt) }}
          </span>
        </div>

        <div class="notes-wrap q-mt-md">
          <div class="notes-label text-caption text-muted">更新说明</div>
          <div class="notes-box">
            <pre v-if="info.releaseNotes" class="notes-text">{{ info.releaseNotes }}</pre>
            <div v-else class="text-muted text-caption">暂无更新摘要，请点击下方按钮前往 GitHub Release 查看详情。</div>
          </div>
        </div>

        <div class="cmd-wrap q-mt-md">
          <div class="cmd-head">
            <span class="text-caption text-muted">Docker Compose 升级命令</span>
            <q-btn
              flat
              dense
              no-caps
              size="sm"
              color="primary"
              :icon="icons.copy"
              label="复制"
              @click="copyUpgradeCmd"
            />
          </div>
          <code class="cmd-code">{{ DOCKER_UPGRADE_CMD }}</code>
        </div>
      </q-card-section>

      <q-separator class="q-mt-xs" />

      <q-card-actions class="update-actions">
        <q-btn
          flat
          no-caps
          color="grey-7"
          label="忽略此版本"
          @click="update.dismissCurrentVersion()"
        />
        <q-space />
        <q-btn
          flat
          no-caps
          label="稍后再说"
          @click="update.closeDialog()"
        />
        <q-btn
          unelevated
          no-caps
          color="primary"
          :icon-right="icons.openInNew"
          label="前往 Release"
          tag="a"
          :href="releaseUrl"
          target="_blank"
          rel="noopener noreferrer"
          @click="update.closeDialog()"
        />
      </q-card-actions>
    </q-card>
  </q-dialog>
</template>

<style scoped lang="scss">
.update-card {
  width: 500px;
  max-width: 94vw;
  border-radius: var(--app-radius);
  background: var(--app-surface);
  color: var(--app-text);
  border: 1px solid var(--app-border);
}
.update-head {
  display: flex;
  align-items: center;
  gap: 12px;
  padding-bottom: 12px;
}
.update-badge {
  width: 40px;
  height: 40px;
  border-radius: 12px;
  display: grid;
  place-items: center;
  flex-shrink: 0;
  background: color-mix(in srgb, var(--q-primary) 14%, transparent);
  color: var(--q-primary);
}
.update-title {
  font-size: 16px;
  font-weight: 650;
  line-height: 1.3;
}
.version-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 10px 12px;
  border-radius: var(--app-radius-sm);
  background: var(--app-surface-2);
  border: 1px solid var(--app-border);
}
.ver-pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 9px;
  border-radius: 999px;
  font-size: 12.5px;
  font-weight: 600;
}
.ver-pill--current {
  background: var(--app-surface);
  border: 1px solid var(--app-border);
  color: var(--app-text-2);
}
.ver-pill--latest {
  background: color-mix(in srgb, var(--q-primary) 14%, transparent);
  border: 1px solid color-mix(in srgb, var(--q-primary) 30%, transparent);
  color: var(--q-primary);
}
.ver-arrow {
  font-size: 13px;
  font-weight: 600;
}
.notes-label {
  font-weight: 550;
  margin-bottom: 6px;
}
.notes-box {
  max-height: 200px;
  overflow-y: auto;
  padding: 10px 12px;
  border-radius: var(--app-radius-sm);
  background: var(--app-surface-2);
  border: 1px solid var(--app-border);
}
.notes-text {
  margin: 0;
  white-space: pre-wrap;
  word-break: break-word;
  font-family: inherit;
  font-size: 13px;
  line-height: 1.65;
  color: var(--app-text);
}
.cmd-wrap {
  padding: 8px 12px 10px;
  border-radius: var(--app-radius-sm);
  background: var(--app-surface-2);
  border: 1px dashed var(--app-border);
}
.cmd-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 4px;
}
.cmd-code {
  display: block;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--app-text);
  overflow-wrap: anywhere;
  user-select: all;
}
.update-actions {
  padding: 10px 16px;
  gap: 6px;
}
</style>
