<template>
  <div class="bg-zinc-100 grid grid-flow-col justify-items-center items-center min-h-screen py-10">
    <div class="w-11/12 md:w-1/2">
      <img
        src="@renderer/libretexts_logo.png"
        alt="LibreTexts"
        class="max-w-xs my-0 mx-auto"
      >
      <div class="bg-white p-6 mt-6 shadow-md shadow-gray-400 rounded-md">
        <Heading :level="3" class="text-center">
          {{ $t('policies.consent_header') }}
        </Heading>
        <template v-if="!declined">
          <p class="mt-4 text-center">
            {{ $t('policies.consent_intro', { email: props.email }) }}
          </p>
          <form @submit.prevent="accept">
            <PolicyConsentChecks
              v-model:acceptTerms="acceptTerms"
              v-model:acknowledgePrivacy="acknowledgePrivacy"
              :termsURL="props.termsURL"
              :privacyURL="props.privacyURL"
            />
            <p v-if="error" class="text-error font-medium text-center my-4">
              {{ $t('common.unknownerror') }}
            </p>
            <Button
              type="submit"
              full-width
              :loading="loading"
              :disabled="loading || !acceptTerms || !acknowledgePrivacy"
            >
              {{ $t('policies.create_account') }}
            </Button>
          </form>
          <button
            type="button"
            class="mt-4 w-full text-sm text-slate-500 hover:underline"
            :disabled="loading"
            @click="decline"
          >
            {{ $t('policies.decline') }}
          </button>
        </template>
        <p v-else class="mt-4 text-center">
          {{ $t('policies.declined') }}
        </p>
      </div>
    </div>
  </div>
</template>

<script lang="ts" setup>
  import { ref } from 'vue';
  import { useI18n } from 'vue-i18n';
  import { Heading, Button } from '@libretexts/davis-vue';
  import { useAxios } from '@renderer/useAxios';
  import { usePageProps } from '@renderer/usePageProps';
  import PolicyConsentChecks from '@components/policies/PolicyConsentChecks.vue';

  const props = usePageProps<{
    token: string;
    email: string;
    firstName: string;
    termsURL: string;
    privacyURL: string;
  }>();
  const axios = useAxios();
  const { locale } = useI18n();

  const acceptTerms = ref(false);
  const acknowledgePrivacy = ref(false);
  const loading = ref(false);
  const error = ref(false);
  const declined = ref(false);

  async function accept() {
    loading.value = true;
    error.value = false;
    try {
      const res = await axios.post('/auth/consent/accept', {
        token: props.token,
        accept_terms: acceptTerms.value,
        acknowledge_privacy: acknowledgePrivacy.value,
        locale: locale.value,
      });
      window.location.assign(res.data.data.redirectTo);
    } catch {
      error.value = true;
      loading.value = false;
    }
  }

  async function decline() {
    loading.value = true;
    try {
      await axios.post('/auth/consent/decline', { token: props.token });
    } catch {
      // A failed decline leaves the hold to its TTL; no account is created either way.
    } finally {
      declined.value = true;
      loading.value = false;
    }
  }
</script>
