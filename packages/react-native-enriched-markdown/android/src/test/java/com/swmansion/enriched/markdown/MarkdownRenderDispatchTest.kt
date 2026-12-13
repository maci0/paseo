package com.swmansion.enriched.markdown

import android.text.Spannable
import com.swmansion.enriched.markdown.parser.MarkdownASTNode
import com.swmansion.enriched.markdown.parser.MarkdownASTNode.NodeType
import com.swmansion.enriched.markdown.renderer.Renderer
import com.swmansion.enriched.markdown.test.MarkdownRenderTestSupport
import com.swmansion.enriched.markdown.test.TestAstFactory.paragraph
import com.swmansion.enriched.markdown.test.TestAstFactory.text
import com.swmansion.enriched.markdown.test.TestAstFactory.unorderedList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(manifest = Config.NONE, sdk = [34])
class MarkdownRenderDispatchTest {
  @Test fun populatedViewUpdatesBeforeReturningEvenWithBusyWorker() {
    val executor = Executors.newSingleThreadExecutor()
    val release = CountDownLatch(1)
    val started = CountDownLatch(1)
    try {
      executor.execute { started.countDown(); release.await() }
      assertTrue(started.await(5, TimeUnit.SECONDS))
      val caller = Thread.currentThread()
      var rendered = false
      dispatchMarkdownRender(true, executor) {
        assertSame(caller, Thread.currentThread())
        rendered = true
      }
      assertTrue(rendered)
    } finally {
      release.countDown()
      executor.shutdownNow()
    }
  }

  @Test fun renderInlineRunsOnCallerEvenWithBusyWorker() {
    val executor = Executors.newSingleThreadExecutor()
    val release = CountDownLatch(1)
    val started = CountDownLatch(1)
    try {
      executor.execute { started.countDown(); release.await() }
      assertTrue(started.await(5, TimeUnit.SECONDS))
      val caller = Thread.currentThread()
      var rendered = false
      dispatchMarkdownRender(false, executor, renderInline = true) {
        assertSame(caller, Thread.currentThread())
        rendered = true
      }
      assertTrue(rendered)
    } finally {
      release.countDown()
      executor.shutdownNow()
    }
  }

  @Test fun threadedAndInlineProduceSameResult() {
    val executor = Executors.newSingleThreadExecutor()
    try {
      val threadedDone = CountDownLatch(1)
      var threaded: String? = null
      dispatchMarkdownRender(false, executor) {
        threaded = "rendered+applied"
        threadedDone.countDown()
      }
      assertTrue(threadedDone.await(5, TimeUnit.SECONDS))

      var inline: String? = null
      dispatchMarkdownRender(false, executor, renderInline = true) {
        inline = "rendered+applied"
      }

      assertEquals(threaded, inline)
      assertEquals("rendered+applied", inline)
    } finally {
      executor.shutdownNow()
    }
  }

  @Test fun firstMountPreparesOnWorker() {
    val executor = Executors.newSingleThreadExecutor()
    val finished = CountDownLatch(1)
    val caller = Thread.currentThread()
    var worker: Thread? = null
    try {
      dispatchMarkdownRender(false, executor) {
        worker = Thread.currentThread()
        finished.countDown()
      }
      assertTrue(finished.await(5, TimeUnit.SECONDS))
      assertNotSame(caller, worker)
    } finally {
      executor.shutdownNow()
    }
  }

  // Threaded (EnrichedMarkdownText.scheduleRender default) vs inline
  // (renderInline=true) must produce identical bytes: same styled text and
  // same spans at same ranges. Mirrors the render body scheduleRender
  // executes (configure + renderDocument) once on a worker thread and once
  // on the caller, each with its own Renderer the way each view owns one.
  // Uses a synthetic AST (TestAstFactory) because Parser.shared needs the
  // native md4c library, unavailable under Robolectric; the dispatch under
  // test is thread placement, not parsing.
  @Test fun textThreadedAndInlineProduceSameBytes() {
    val style = MarkdownRenderTestSupport.styleConfig()
    val document =
      MarkdownASTNode(
        NodeType.Document,
        children =
          listOf(
            paragraph(
              MarkdownASTNode(NodeType.Strong, children = listOf(text("bold"))),
              text(" and "),
              MarkdownASTNode(
                NodeType.Link,
                attributes = mapOf("href" to "https://example.com"),
                children = listOf(text("link")),
              ),
              text(" paragraph."),
            ),
            unorderedList(
              MarkdownASTNode(NodeType.ListItem, children = listOf(paragraph(text("one")))),
              MarkdownASTNode(NodeType.ListItem, children = listOf(paragraph(text("two")))),
            ),
          ),
      )

    fun renderOnCurrentThread(): Spannable {
      val renderer = Renderer()
      renderer.configure(style, RuntimeEnvironment.getApplication())
      return renderer.renderDocument(document)
    }

    val executor = Executors.newSingleThreadExecutor()
    try {
      val threadedDone = CountDownLatch(1)
      var threaded: Spannable? = null
      var threadedError: Throwable? = null
      executor.execute {
        try {
          threaded = renderOnCurrentThread()
        } catch (t: Throwable) {
          threadedError = t
        } finally {
          threadedDone.countDown()
        }
      }
      assertTrue("threaded render did not finish", threadedDone.await(10, TimeUnit.SECONDS))
      assertNull(threadedError)

      val inline = renderOnCurrentThread()

      assertNotNull(threaded)
      assertEquals(threaded.toString(), inline.toString())
      fun spanKeys(s: Spannable): List<Triple<String, Int, Int>> =
        s.getSpans(0, s.length, Any::class.java).map { span ->
          Triple(
            span.javaClass.name,
            s.getSpanStart(span),
            s.getSpanEnd(span),
          )
        }
      assertEquals(spanKeys(threaded!!), spanKeys(inline))
      assertFalse("fixture must render spans", spanKeys(inline).isEmpty())
    } finally {
      executor.shutdownNow()
    }
  }
}
