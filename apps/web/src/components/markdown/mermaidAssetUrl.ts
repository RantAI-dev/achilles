// Lazy Vite asset URL seam for Mermaid's classic single-file bundle.
// Loaded only when the first diagram spawns the sandboxed renderer iframe so the app bundle
// never imports Mermaid JS.
import mermaidScriptUrl from 'mermaid/dist/mermaid.min.js?url';

export default mermaidScriptUrl;
