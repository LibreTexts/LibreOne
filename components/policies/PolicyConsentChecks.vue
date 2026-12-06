<template>
  <div class="my-4 space-y-2 text-sm text-gray-700">
    <label class="flex items-start gap-2">
      <input
        id="accept_terms_input"
        :checked="acceptTerms"
        type="checkbox"
        class="mt-1"
        required
        @change="$emit('update:acceptTerms', ($event.target as HTMLInputElement).checked)"
      >
      <i18n-t keypath="register.accept_terms" tag="span">
        <template #tos>
          <a :href="termsURL" target="_blank" rel="noreferrer" class="text-accent">{{ $t('common.tos') }}</a>
        </template>
      </i18n-t>
    </label>
    <label class="flex items-start gap-2">
      <input
        id="acknowledge_privacy_input"
        :checked="acknowledgePrivacy"
        type="checkbox"
        class="mt-1"
        required
        @change="$emit('update:acknowledgePrivacy', ($event.target as HTMLInputElement).checked)"
      >
      <i18n-t keypath="register.acknowledge_privacy" tag="span">
        <template #privpolicy>
          <a :href="privacyURL" target="_blank" rel="noreferrer" class="text-accent">{{ $t('common.privpolicy') }}</a>
        </template>
      </i18n-t>
    </label>
  </div>
</template>

<script lang="ts" setup>
  defineProps<{
    termsURL: string;
    privacyURL: string;
    acceptTerms: boolean;
    acknowledgePrivacy: boolean;
  }>();
  defineEmits<{
    (e: 'update:acceptTerms', value: boolean): void;
    (e: 'update:acknowledgePrivacy', value: boolean): void;
  }>();
</script>
