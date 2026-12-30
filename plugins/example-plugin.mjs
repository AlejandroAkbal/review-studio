/**
 * Example hackable Review Studio plugin.
 *
 * Pass via `--plugin ./plugins/example-plugin.mjs` or save as
 * `review-studio.config.mjs` inside your `--data-dir`.
 */
export default {
  name: 'example-plugin',

  /**
   * Mutate proxied HTML before Review Studio injects its bridge.
   * Useful for injecting debug overlays, feature flags, or mock banners.
   */
  async onBeforeProxyResponse(ctx) {
    // Example: inject a data attribute showing which variant is being reviewed
    if (ctx.html && ctx.variant?.id) {
      return {
        html: ctx.html.replace('<body', `<body data-review-variant="${ctx.variant.id}"`),
      };
    }
    return ctx;
  },

  /**
   * Optional custom transcriber hook.
   * Return `{ text: string, segments?: [{ start: number, text: string }] }`
   * to automatically merge spoken words into `summary.md` and `transcript.json`.
   */
  // async transcribeAudio({ audioPath, slug, reviewId }) {
  //   return { text: '...', segments: [{ start: 0, text: '...' }] };
  // },

  /**
   * Runs after a review bundle is saved to disk.
   * Use this to ping Slack/Discord, open a GitHub PR comment, or trigger your agent loop.
   */
  async onReviewSaved(record, target) {
    console.log(
      `[example-plugin] saved review ${record.id} for "${target?.title || record.meta.previewSlug}" (${record.meta.eventCount} events)`,
    );
  },
};
