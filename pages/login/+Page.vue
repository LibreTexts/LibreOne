<template>
  <RegistrationShell
    :headline="$t('register.brand_headline')"
    :supporting="$t('register.brand_supporting')"
    :footer="$t('register.brand_footer')"
  >
    <form
      class="flex flex-col gap-5"
      novalidate
      @submit="submitForm"
    >
      <div class="flex flex-col gap-1.5">
        <Heading
          :level="1"
          class="!text-3xl"
        >
          {{ $t('login.header') }}
        </Heading>
        <p class="text-base text-zinc-600">
          <i18n-t keypath="login.noaccount">
            <template #register>
              <a
                :href="props.registerURL"
                class="font-medium text-primary"
              >{{ $t('login.register') }}</a>
            </template>
          </i18n-t>
        </p>
      </div>

      <div class="grid grid-cols-2 gap-2.5">
        <Button
          as="a"
          variant="outline"
          full-width
          :href="props.googleLoginURL"
        >
          <template #icon>
            <img
              src="@renderer/google_icon.png"
              alt=""
              class="h-5 w-5"
            >
          </template>
          Google
        </Button>
        <Button
          as="a"
          variant="outline"
          full-width
          :href="props.microsoftLoginURL"
        >
          <template #icon>
            <img
              src="@renderer/microsoft_icon.png"
              alt=""
              class="h-5 w-5"
            >
          </template>
          Microsoft
        </Button>
      </div>

      <div
        class="flex items-center gap-3 text-sm text-zinc-500"
        role="separator"
      >
        <span class="h-px flex-1 bg-zinc-200" />
        {{ $t('common.or') }}
        <span class="h-px flex-1 bg-zinc-200" />
      </div>

      <Input
        name="email"
        type="email"
        autocomplete="username"
        :label="$t('common.email')"
        :placeholder="$t('common.email_placeholder')"
        v-model="email"
        :error="Boolean(emailError)"
        :error-message="emailError"
        required
      />

      <div class="flex flex-col gap-2">
        <Input
          name="password"
          :type="showPassword ? 'text' : 'password'"
          autocomplete="current-password"
          :label="$t('common.password')"
          v-model="password"
          required
        />
        <div class="flex justify-between text-xs text-zinc-500">
          <button
            type="button"
            class="underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
            @click="showPassword = !showPassword"
          >
            {{ showPassword ? $t('common.hide') : $t('common.show') }} {{ $t('common.password') }}
          </button>
          <a
            :href="props.recoveryURL"
            class="font-medium text-primary"
          >{{ $t('login.forgotpassword') }}</a>
        </div>
      </div>

      <p
        v-if="formError"
        class="text-sm font-medium text-error"
        role="alert"
      >
        {{ formError }}
      </p>

      <Button
        type="submit"
        full-width
        class="max-md:min-h-12"
        :loading="loading"
        :disabled="loading"
      >
        {{ $t('common.signin') }}
      </Button>
    </form>
  </RegistrationShell>
</template>

<script lang="ts" setup>
  import { ref } from 'vue';
  import { AxiosError } from 'axios';
  import { useI18n } from 'vue-i18n';
  import { Button, Heading, Input } from '@libretexts/davis-vue';
  import { useAxios } from '@renderer/useAxios';
  import { usePageProps } from '@renderer/usePageProps';
  import RegistrationShell from '@components/registration/RegistrationShell.vue';

  const props = usePageProps<{
    service?: string;
    registerURL: string;
    recoveryURL: string;
    googleLoginURL: string;
    microsoftLoginURL: string;
  }>();

  const { t } = useI18n();
  const axios = useAxios();

  const email = ref('');
  const password = ref('');
  const showPassword = ref(false);
  const loading = ref(false);
  const emailError = ref('');
  const formError = ref('');

  const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  async function submitForm(event: Event) {
    event.preventDefault();
    emailError.value = '';
    formError.value = '';
    if (!emailPattern.test(email.value.trim())) {
      emailError.value = t('register.email_invalid');
      return;
    }
    if (!password.value) {
      formError.value = t('login.invalid');
      return;
    }
    loading.value = true;
    try {
      const result = await axios.post('/auth/password-login', {
        email: email.value.trim(),
        password: password.value,
        ...(props.service && { service: props.service }),
      });
      // Keep the spinner up while the browser hops through CAS.
      window.location.assign(result.data.data.redirectURL);
    } catch (error) {
      loading.value = false;
      password.value = '';
      const status = error instanceof AxiosError ? error.response?.status : undefined;
      if (status === 401) formError.value = t('login.invalid');
      else if (status === 403) formError.value = t('login.blocked');
      else if (status === 429) formError.value = t('login.ratelimited');
      else formError.value = t('common.unknownerror');
    }
  }
</script>
