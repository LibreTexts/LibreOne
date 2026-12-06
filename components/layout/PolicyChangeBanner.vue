<template>
  <div
    v-if="pending.length && !dismissed"
    class="flex flex-wrap gap-x-4 gap-y-2 bg-primary text-white px-4 py-2.5 w-full justify-center items-center text-base"
  >
    <span class="font-semibold">{{ $t('policies.banner', { date: effectiveDate }) }}</span>
    <a
      v-for="v in pending"
      :key="v.id"
      :href="v.url"
      target="_blank"
      rel="noreferrer"
      class="underline"
    >
      {{ $t('policies.review') }} {{ $t(v.document_type === 'terms_of_service' ? 'common.tos' : 'common.privpolicy') }}
    </a>
    <button type="button" class="underline font-semibold" :disabled="loading" @click="acceptNow">
      {{ $t('policies.accept_now') }}
    </button>
    <button type="button" class="underline" @click="dismiss">{{ $t('policies.dismiss') }}</button>
    <span v-if="error" class="font-semibold">{{ $t('common.unknownerror') }}</span>
  </div>
</template>

<script lang="ts" setup>
import { computed, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useAxios } from '@renderer/useAxios';

type PendingVersion = { id: number; document_type: string; url: string; effective_at: string };

const axios = useAxios();
const { locale } = useI18n();
const pending = ref<PendingVersion[]>([]);
const dismissed = ref(false);
const loading = ref(false);
const error = ref(false);

const dismissKey = computed(() => `policy-banner-dismissed:${pending.value.map((v) => v.id).join(',')}`);
const effectiveDate = computed(() => {
  const earliest = pending.value.map((v) => v.effective_at).sort()[0];
  return earliest
    ? new Date(earliest).toLocaleDateString(locale.value, { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' })
    : '';
});

onMounted(async () => {
  try {
    const res = await axios.get('/users/me/policy-status');
    pending.value = res.data.data
      .filter((s: { status: string }) => s.status === 'pending')
      .map((s: { pending_version: PendingVersion }) => s.pending_version);
  } catch {
    return;
  }
  try {
    dismissed.value = localStorage.getItem(dismissKey.value) === '1';
  } catch {
    // Storage blocked: banner just shows again.
  }
});

function dismiss() {
  dismissed.value = true;
  try {
    localStorage.setItem(dismissKey.value, '1');
  } catch {
    // Storage blocked: dismissal lasts for this page only.
  }
}

async function acceptNow() {
  loading.value = true;
  error.value = false;
  try {
    await axios.post('/users/me/policy-acceptances', { document_version_ids: pending.value.map((v) => v.id) });
    pending.value = [];
  } catch {
    error.value = true;
  } finally {
    loading.value = false;
  }
}
</script>
