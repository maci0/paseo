package com.swmansion.enriched.markdown

import java.util.concurrent.Executor

// Keep populated views in step with Fabric geometry when streaming blocks move or collapse.
// First mounts retain worker preparation so large history rows do not parse on the UI thread.
// renderInline forces the synchronous (populated-view) path; it is the switch a test or a
// caller uses to run the same render inline and compare threaded vs inline results.
// Default false keeps first mounts on the worker.
internal fun dispatchMarkdownRender(hasContent: Boolean, executor: Executor, renderInline: Boolean = false, render: () -> Unit) {
  if (hasContent || renderInline) render() else executor.execute(render)
}
