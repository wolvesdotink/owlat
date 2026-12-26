/**
 * What the composer does with the email renderer: draw "Preview as sent" and keep
 * an open design in step with the body. One module, so both are one chunk, loaded
 * with `loadPostboxRenderer`. A static import would put the renderer on every page
 * with a composer.
 */
export { createDesignSync } from '~/utils/postboxDesignSync';
export { buildSentPreview } from '~/utils/postboxSentPreviewRender';
