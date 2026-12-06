<template>
  <div class="bg-zinc-100 grid grid-flow-col justify-items-center items-center min-h-screen py-10">
    <div class="w-11/12 md:w-1/2">
      <img src="@renderer/libretexts_logo.png" alt="LibreTexts" class="max-w-xs my-0 mx-auto">
      <div class="bg-white p-6 mt-6 shadow-md shadow-gray-400 rounded-md">
        <Heading :level="3" class="text-center">
          {{ $t('policies.update_header') }}
        </Heading>
        <p class="mt-4 text-center">{{ $t('policies.update_intro') }}</p>
        <ul class="mt-6 space-y-4">
          <li v-for="v in props.versions" :key="v.id">
            <a :href="v.url" target="_blank" rel="noreferrer" class="text-accent font-medium">
              {{ $t(v.document_type === 'terms_of_service' ? 'common.tos' : 'common.privpolicy') }}
            </a>
            <p v-if="v.change_summary" class="text-sm text-slate-600 mt-1">
              <span class="font-medium">{{ $t('policies.summary_label') }}:</span> {{ v.change_summary }}
            </p>
          </li>
        </ul>
        <p v-if="error" class="text-error font-medium text-center my-4">
          {{ $t('common.unknownerror') }}
        </p>
        <Button class="mt-6" full-width :loading="loading" :disabled="loading" @click="accept">
          {{ $t('policies.accept_continue') }}
        </Button>
        <button
          v-if="!declined"
          type="button"
          class="mt-4 w-full text-sm text-slate-500 hover:underline"
          @click="declined = true"
        >
          {{ $t('policies.decline_update') }}
        </button>
        <div v-else class="mt-4 text-sm text-slate-600 text-center">
          <i18n-t keypath="policies.decline_update_info" tag="p">
            <template #support>
              <a href="https://commons.libretexts.org/support/contact" target="_blank" rel="noreferrer" class="text-accent">
                {{ $t('policies.support') }}
              </a>
            </template>
          </i18n-t>
          <a href="/api/v1/auth/logout" class="block mt-2 text-accent">{{ $t('common.logout') }}</a>
        </div>
      </div>
    </div>
  </div>
</template>

<script lang="ts" setup>
  import { ref } from 'vue';
  import { Heading, Button } from '@libretexts/davis-vue';
  import { useAxios } from '@renderer/useAxios';
  import { usePageProps } from '@renderer/usePageProps';

  const props = usePageProps<{
    returnTo: string;
    versions: { id: number; document_type: string; url: string; change_summary: string | null }[];
  }>();
  const axios = useAxios();

  const loading = ref(false);
  const error = ref(false);
  const declined = ref(false);

  async function accept() {
    loading.value = true;
    error.value = false;
    try {
      await axios.post('/users/me/policy-acceptances', {
        document_version_ids: props.versions.map((v) => v.id),
      });
      window.location.assign(props.returnTo);
    } catch {
      error.value = true;
      loading.value = false;
    }
  }
</script>
