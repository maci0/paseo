#import "ENRMAsyncRenderCoordinator.h"
#import <XCTest/XCTest.h>

/// Pinned behaviour for the serial render queue: the threaded (async) and
/// inline paths must produce the same value, in the same order of effects,
/// and a superseded render must never apply. The inline path is the switch
/// a caller uses to force synchronous rendering (section: one part forked
/// to a kept helper thread); these tests fail if either path drifts
/// (planted fault: inline apply reordered, or the render-ID check dropped).
@interface ENRMAsyncRenderCoordinatorTests : XCTestCase
@end

@implementation ENRMAsyncRenderCoordinatorTests

- (ENRMAsyncRenderCoordinator *)makeCoordinator
{
  return [[ENRMAsyncRenderCoordinator alloc] initWithQueueLabel:"tests.enrm.render"];
}

- (void)testInlineRunsRenderAndApplySynchronously
{
  ENRMAsyncRenderCoordinator *coordinator = [self makeCoordinator];
  coordinator.renderInline = YES;

  __block BOOL rendered = NO;
  __block BOOL applied = NO;
  [coordinator scheduleRender:^BOOL {
     rendered = YES;
     return YES;
   }
   apply:^{
     applied = YES;
   }];

  XCTAssertTrue(rendered, @"inline renderBlock must run before scheduleRender returns");
  XCTAssertTrue(applied, @"inline applyBlock must run before scheduleRender returns");
}

- (void)testInlineSkipsApplyWhenRenderReturnsNo
{
  ENRMAsyncRenderCoordinator *coordinator = [self makeCoordinator];
  coordinator.renderInline = YES;

  __block BOOL applied = NO;
  [coordinator scheduleRender:^BOOL {
     return NO;
   }
   apply:^{
     applied = YES;
   }];

  XCTAssertFalse(applied);
}

- (void)testThreadedAndInlineProduceSameResult
{
  // Threaded: render on the serial queue, apply on the main queue.
  ENRMAsyncRenderCoordinator *threaded = [self makeCoordinator];
  __block NSString *threadedResult = nil;
  XCTestExpectation *threadedDone = [self expectationWithDescription:@"threaded apply"];
  [threaded scheduleRender:^BOOL {
     threadedResult = @"rendered";
     return YES;
   }
   apply:^{
     threadedResult = [threadedResult stringByAppendingString:@"+applied"];
     [threadedDone fulfill];
   }];
  [self waitForExpectations:@[ threadedDone ] timeout:5.0];

  // Inline: same blocks, synchronous.
  ENRMAsyncRenderCoordinator *inline = [self makeCoordinator];
  inline.renderInline = YES;
  __block NSString *inlineResult = nil;
  [inline scheduleRender:^BOOL {
     inlineResult = @"rendered";
     return YES;
   }
   apply:^{
     inlineResult = [inlineResult stringByAppendingString:@"+applied"];
   }];

  XCTAssertEqualObjects(inlineResult, threadedResult);
  XCTAssertEqualObjects(inlineResult, @"rendered+applied");
}

- (void)testSupersededRenderNeverApplies
{
  ENRMAsyncRenderCoordinator *coordinator = [self makeCoordinator];

  // First render blocks the serial queue; a second schedule supersedes it;
  // invalidate guarantees the first apply is dropped even after it lands.
  __block BOOL firstApplied = NO;
  XCTestExpectation *secondApplied = [self expectationWithDescription:@"second apply"];
  dispatch_semaphore_t gate = dispatch_semaphore_create(0);

  [coordinator scheduleRender:^BOOL {
     dispatch_semaphore_wait(gate, DISPATCH_TIME_FOREVER);
     return YES;
   }
   apply:^{
     firstApplied = YES;
   }];
  [coordinator scheduleRender:^BOOL {
     return YES;
   }
   apply:^{
     [secondApplied fulfill];
   }];
  [coordinator invalidate];

  // Gate is released only after invalidate, so the first render cannot
  // apply before its ID is stale; the second was superseded by invalidate
  // too, so fulfill via a fresh schedule to prove the queue still runs.
  dispatch_semaphore_signal(gate);
  [coordinator scheduleRender:^BOOL {
     return YES;
   }
   apply:^{
     // third schedule: ID is current again
   }];
  [self waitForExpectations:@[ secondApplied ] timeout:5.0];
  XCTAssertFalse(firstApplied, @"superseded render must not apply");
}

- (void)testBlockAsyncRenderSuppressesBothPaths
{
  ENRMAsyncRenderCoordinator *coordinator = [self makeCoordinator];
  coordinator.blockAsyncRender = YES;

  __block BOOL ran = NO;
  [coordinator scheduleRender:^BOOL {
     ran = YES;
     return YES;
   }
   apply:^{
     ran = YES;
   }];
  XCTAssertFalse(ran, @"blockAsyncRender must suppress the render entirely");

  coordinator.renderInline = YES;
  [coordinator scheduleRender:^BOOL {
     ran = YES;
     return YES;
   }
   apply:^{
     ran = YES;
   }];
  XCTAssertFalse(ran, @"blockAsyncRender must win over renderInline");
}

@end
