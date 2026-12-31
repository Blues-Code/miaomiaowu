//go:build darwin

#import <Cocoa/Cocoa.h>
#import <Carbon/Carbon.h>
extern void srRemoteEmergency(void);
extern void srRegisterEmergencyResult(int);
static OSStatus emergencyHotKey(EventHandlerCallRef next, EventRef event, void *data) {
    EventHotKeyID key;
    if (GetEventParameter(event,kEventParamDirectObject,typeEventHotKeyID,NULL,sizeof(key),NULL,&key) != noErr ||
        key.signature != 'SRex' || key.id != 1) return eventNotHandledErr;
    srRemoteEmergency();
    return noErr;
}
#import <WebKit/WebKit.h>
#import <QuartzCore/QuartzCore.h>
#import <CoreGraphics/CoreGraphics.h>

extern int sr_mac_check_screen_perm(void);
extern int sr_mac_check_access_perm(void);
extern void srMacOnRemoteDeskClosed(void);

// ==================== Native Floating Drag-to-System-Settings Helper (Apple-Native UX) ====================

@interface SRDragAppPillView : NSView <NSDraggingSource>
@property (copy) NSString *appPath;
@property (strong) NSImage *appIcon;
@property (assign) NSPoint downPt;
@property (assign) BOOL hovered;
@end

@implementation SRDragAppPillView

- (instancetype)initWithFrame:(NSRect)frame appPath:(NSString *)path icon:(NSImage *)icon {
    self = [super initWithFrame:frame];
    if (self) {
        self.appPath = path;
        self.appIcon = icon;
        self.wantsLayer = YES;
        self.layer.cornerRadius = 11.0;
        self.layer.borderWidth = 1.0;
        self.layer.masksToBounds = YES;

        NSImageView *iv = [[NSImageView alloc] initWithFrame:NSMakeRect(10, 7, 26, 26)];
        iv.image = icon ?: [NSApp applicationIconImage];
        iv.imageScaling = NSImageScaleProportionallyUpOrDown;
        [self addSubview:iv];

        NSTextField *lbl = [NSTextField labelWithString:@"灵域 · CloudRealm"];
        lbl.frame = NSMakeRect(44, 10, frame.size.width - 108, 20);
        lbl.font = [NSFont systemFontOfSize:13.5 weight:NSFontWeightMedium];
        lbl.textColor = [NSColor labelColor];
        lbl.lineBreakMode = NSLineBreakByTruncatingTail;
        [self addSubview:lbl];

        NSTextField *hint = [NSTextField labelWithString:@"按住拖入"];
        hint.frame = NSMakeRect(frame.size.width - 62, 11, 52, 18);
        hint.alignment = NSTextAlignmentRight;
        hint.font = [NSFont systemFontOfSize:11 weight:NSFontWeightMedium];
        hint.textColor = [NSColor secondaryLabelColor];
        [self addSubview:hint];

        [self updateAppearanceColors];
        NSTrackingArea *ta = [[NSTrackingArea alloc] initWithRect:self.bounds
                                                          options:(NSTrackingMouseEnteredAndExited | NSTrackingActiveAlways | NSTrackingInVisibleRect)
                                                            owner:self
                                                         userInfo:nil];
        [self addTrackingArea:ta];
    }
    return self;
}

- (void)updateAppearanceColors {
    BOOL isDark = [self.effectiveAppearance bestMatchFromAppearancesWithNames:@[NSAppearanceNameAqua, NSAppearanceNameDarkAqua]] == NSAppearanceNameDarkAqua;
    if (isDark) {
        self.layer.backgroundColor = [NSColor colorWithWhite:1.0 alpha:(self.hovered ? 0.16 : 0.11)].CGColor;
        self.layer.borderColor = [NSColor colorWithWhite:1.0 alpha:(self.hovered ? 0.28 : 0.16)].CGColor;
    } else {
        self.layer.backgroundColor = [NSColor colorWithWhite:1.0 alpha:(self.hovered ? 0.98 : 0.88)].CGColor;
        self.layer.borderColor = [NSColor colorWithWhite:0.0 alpha:(self.hovered ? 0.18 : 0.10)].CGColor;
    }
}

- (void)viewDidChangeEffectiveAppearance {
    [super viewDidChangeEffectiveAppearance];
    [self updateAppearanceColors];
}

- (void)mouseEntered:(NSEvent *)event {
    (void)event;
    self.hovered = YES;
    [self updateAppearanceColors];
    [[NSCursor openHandCursor] set];
}

- (void)mouseExited:(NSEvent *)event {
    (void)event;
    self.hovered = NO;
    [self updateAppearanceColors];
    [[NSCursor arrowCursor] set];
}

- (BOOL)acceptsFirstMouse:(NSEvent *)event {
    (void)event;
    return YES;
}

- (BOOL)mouseDownCanMoveWindow {
    return NO;
}

- (NSView *)hitTest:(NSPoint)point {
    if (NSPointInRect(point, self.frame)) {
        return self;
    }
    return nil;
}

- (void)mouseDown:(NSEvent *)event {
    self.downPt = event.locationInWindow;
    [[NSCursor closedHandCursor] set];
}

- (void)mouseUp:(NSEvent *)event {
    (void)event;
    [[NSCursor openHandCursor] set];
}

- (void)mouseDragged:(NSEvent *)event {
    if (!self.appPath || self.appPath.length == 0) return;
    NSPoint p = event.locationInWindow;
    if (hypot(p.x - self.downPt.x, p.y - self.downPt.y) < 3.0) return;

    NSURL *appURL = [NSURL fileURLWithPath:self.appPath];
    if (!appURL) return;

    NSDraggingItem *item = [[NSDraggingItem alloc] initWithPasteboardWriter:appURL];
    NSImage *img = self.appIcon ?: [NSApp applicationIconImage];
    NSPoint localPt = [self convertPoint:p fromView:nil];
    NSRect dragRect = NSMakeRect(localPt.x - 24, localPt.y - 24, 48, 48);
    [item setDraggingFrame:dragRect contents:img];
    [self beginDraggingSessionWithItems:@[item] event:event source:self];
}

- (void)draggingSession:(NSDraggingSession *)session willBeginAtPoint:(NSPoint)screenPoint {
    (void)session;
    (void)screenPoint;
    if (self.window) {
        self.window.alphaValue = 0.22;
    }
}

- (void)draggingSession:(NSDraggingSession *)session endedAtPoint:(NSPoint)screenPoint operation:(NSDragOperation)operation {
    (void)session;
    (void)screenPoint;
    (void)operation;
    if (self.window) {
        self.window.alphaValue = 1.0;
    }
    [[NSCursor arrowCursor] set];
}

- (NSDragOperation)draggingSession:(NSDraggingSession *)session sourceOperationMaskForDraggingContext:(NSDraggingContext)context {
    (void)session;
    (void)context;
    return NSDragOperationCopy | NSDragOperationLink | NSDragOperationGeneric;
}

@end

@interface SRPermDragHelper : NSObject
@property (strong) NSPanel *panel;
@property (strong) NSTimer *pollTimer;
@property (assign) int pollCount;
@property (strong) id workspaceObserver;
@property (copy) NSString *kind; // @"screen" or @"accessibility"
@end

static SRPermDragHelper *gPermHelper = nil;

@implementation SRPermDragHelper

- (void)dismiss:(id)sender {
    (void)sender;
    if (self.pollTimer) {
        [self.pollTimer invalidate];
        self.pollTimer = nil;
    }
    if (self.workspaceObserver) {
        [[[NSWorkspace sharedWorkspace] notificationCenter] removeObserver:self.workspaceObserver];
        self.workspaceObserver = nil;
    }
    if (self.panel) {
        [self.panel orderOut:nil];
        self.panel = nil;
    }
}

- (void)pollGranted:(NSTimer *)t {
    (void)t;
    self.pollCount++;
    if (self.pollCount > 460) {
        // Stop polling automatically after ~5 minutes if user abandoned System Settings
        [self dismiss:nil];
        return;
    }
    BOOL ok = [self.kind isEqualToString:@"accessibility"]
        ? (sr_mac_check_access_perm() != 0)
        : (sr_mac_check_screen_perm() != 0);
    if (ok) {
        [self dismiss:nil];
    }
}

- (NSRect)findSystemSettingsFrame {
    // Match System Settings by bundle ID PID instead of hardcoded English/Chinese owner names
    NSMutableSet<NSNumber *> *settingsPIDs = [NSMutableSet set];
    for (NSRunningApplication *app in [[NSWorkspace sharedWorkspace] runningApplications]) {
        NSString *bid = app.bundleIdentifier ?: @"";
        if ([bid isEqualToString:@"com.apple.systempreferences"] || [bid isEqualToString:@"com.apple.Settings"]) {
            [settingsPIDs addObject:@(app.processIdentifier)];
        }
    }
    NSArray *wins = (__bridge_transfer NSArray *)CGWindowListCopyWindowInfo(
        kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
        kCGNullWindowID
    );
    CGFloat primaryH = 0;
    NSArray<NSScreen *> *screens = [NSScreen screens];
    if (screens.count > 0) {
        primaryH = screens[0].frame.size.height;
    }
    for (NSDictionary *w in wins) {
        NSNumber *pid = w[(__bridge NSString *)kCGWindowOwnerPID];
        if (!pid || ![settingsPIDs containsObject:pid]) continue;
        NSDictionary *b = w[(__bridge NSString *)kCGWindowBounds];
        if (!b) continue;
        CGFloat x = [b[@"X"] doubleValue];
        CGFloat y = [b[@"Y"] doubleValue];
        CGFloat width = [b[@"Width"] doubleValue];
        CGFloat height = [b[@"Height"] doubleValue];
        if (width >= 480 && height >= 360) {
            CGFloat nsY = primaryH - y - height;
            return NSMakeRect(x, nsY, width, height);
        }
    }
    return NSZeroRect;
}

- (void)showForKind:(NSString *)kind appPath:(NSString *)appPath appIcon:(NSImage *)appIcon {
    [self dismiss:nil];
    self.kind = kind ?: @"screen";
    BOOL isAccess = [self.kind isEqualToString:@"accessibility"];

    CGFloat w = 446.0;
    CGFloat h = 110.0;
    NSPanel *p = [[NSPanel alloc] initWithContentRect:NSMakeRect(0, 0, w, h)
                                            styleMask:(NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel)
                                              backing:NSBackingStoreBuffered
                                                defer:NO];
    p.level = NSFloatingWindowLevel;
    p.opaque = NO;
    p.backgroundColor = [NSColor clearColor];
    p.hasShadow = YES;
    p.movableByWindowBackground = NO;
    p.hidesOnDeactivate = NO;
    p.collectionBehavior = NSWindowCollectionBehaviorMoveToActiveSpace;

    NSVisualEffectView *bg = [[NSVisualEffectView alloc] initWithFrame:NSMakeRect(0, 0, w, h)];
    bg.material = NSVisualEffectMaterialPopover;
    bg.blendingMode = NSVisualEffectBlendingModeBehindWindow;
    bg.state = NSVisualEffectStateActive;
    bg.wantsLayer = YES;
    bg.layer.cornerRadius = 16.0;
    bg.layer.borderWidth = 1.0;
    bg.layer.borderColor = [NSColor colorWithWhite:0.5 alpha:0.25].CGColor;
    bg.layer.masksToBounds = YES;
    p.contentView = bg;

    // Animated blue Up-Arrow indicator
    NSImageView *arrow = [[NSImageView alloc] initWithFrame:NSMakeRect(58, h - 40, 22, 22)];
    if (@available(macOS 11.0, *)) {
        NSImageSymbolConfiguration *symCfg = [NSImageSymbolConfiguration configurationWithPointSize:18 weight:NSFontWeightBold];
        NSImage *sym = [[NSImage imageWithSystemSymbolName:@"arrow.up.circle.fill" accessibilityDescription:@"向上拖拽"] imageWithSymbolConfiguration:symCfg];
        arrow.image = sym;
        arrow.contentTintColor = [NSColor systemBlueColor];
    }
    arrow.wantsLayer = YES;
    CABasicAnimation *bounce = [CABasicAnimation animationWithKeyPath:@"transform.translation.y"];
    bounce.fromValue = @(-2.0);
    bounce.toValue = @(3.5);
    bounce.duration = 0.75;
    bounce.autoreverses = YES;
    bounce.repeatCount = HUGE_VALF;
    bounce.timingFunction = [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionEaseInEaseOut];
    [arrow.layer addAnimation:bounce forKey:@"srArrowBounce"];
    [bg addSubview:arrow];

    NSString *permName = isAccess ? @"辅助功能" : @"屏幕录制";
    NSMutableAttributedString *attr = [[NSMutableAttributedString alloc] initWithString:[NSString stringWithFormat:@"将「灵域」拖拽到上方列表中，开启「%@」", permName]
                                                                            attributes:@{
        NSFontAttributeName: [NSFont systemFontOfSize:13 weight:NSFontWeightRegular],
        NSForegroundColorAttributeName: [NSColor secondaryLabelColor],
    }];
    NSRange r1 = [attr.string rangeOfString:@"「灵域」"];
    if (r1.location != NSNotFound) {
        [attr addAttributes:@{NSFontAttributeName: [NSFont systemFontOfSize:13 weight:NSFontWeightSemibold], NSForegroundColorAttributeName: [NSColor labelColor]} range:r1];
    }
    NSRange r2 = [attr.string rangeOfString:[NSString stringWithFormat:@"「%@」", permName]];
    if (r2.location != NSNotFound) {
        [attr addAttributes:@{NSFontAttributeName: [NSFont systemFontOfSize:13 weight:NSFontWeightSemibold], NSForegroundColorAttributeName: [NSColor labelColor]} range:r2];
    }
    NSTextField *titleLbl = [NSTextField labelWithAttributedString:attr];
    titleLbl.frame = NSMakeRect(86, h - 38, w - 102, 20);
    [bg addSubview:titleLbl];

    // Close / Back button on left
    NSButton *closeBtn = [[NSButton alloc] initWithFrame:NSMakeRect(16, 20, 28, 28)];
    closeBtn.bezelStyle = NSBezelStyleTexturedRounded;
    closeBtn.bordered = NO;
    closeBtn.title = @"✕";
    closeBtn.font = [NSFont systemFontOfSize:13 weight:NSFontWeightMedium];
    closeBtn.target = self;
    closeBtn.action = @selector(dismiss:);
    closeBtn.toolTip = @"关闭拖拽引导";
    [bg addSubview:closeBtn];

    // Draggable 灵域 App Pill (NSDraggingSource)
    SRDragAppPillView *pill = [[SRDragAppPillView alloc] initWithFrame:NSMakeRect(54, 14, w - 70, 40)
                                                               appPath:appPath
                                                                  icon:appIcon];
    [bg addSubview:pill];

    self.panel = p;
    self.pollCount = 0;

    __weak SRPermDragHelper *weakSelf = self;
    void (^placePanel)(void) = ^{
        SRPermDragHelper *strongSelf = weakSelf;
        if (!strongSelf || !strongSelf.panel) return;
        NSRect sysRect = [strongSelf findSystemSettingsFrame];
        NSPoint origin;
        if (!NSIsEmptyRect(sysRect)) {
            // Anchor near the bottom of System Settings right pane so the entire list above is 100% uncovered!
            CGFloat rightPaneCenterX = sysRect.origin.x + 215.0 + (sysRect.size.width - 215.0) / 2.0;
            origin.x = rightPaneCenterX - w / 2.0;
            origin.y = sysRect.origin.y + 20.0;
        } else {
            NSRect vf = [NSScreen mainScreen].visibleFrame;
            origin.x = NSMidX(vf) - w / 2.0;
            origin.y = vf.origin.y + 60.0;
        }
        [strongSelf.panel setFrameOrigin:origin];
        NSRunningApplication *front = [[NSWorkspace sharedWorkspace] frontmostApplication];
        NSString *bid = front ? (front.bundleIdentifier ?: @"") : @"";
        if ([bid isEqualToString:@"com.apple.systempreferences"] || [bid isEqualToString:@"com.apple.Settings"]) {
            [strongSelf.panel orderFrontRegardless];
        }
    };

    // Only float while System Settings is the frontmost active window (never cover Terminal / 灵域 / other apps!)
    self.workspaceObserver = [[[NSWorkspace sharedWorkspace] notificationCenter]
        addObserverForName:NSWorkspaceDidActivateApplicationNotification
                    object:nil
                     queue:[NSOperationQueue mainQueue]
                usingBlock:^(NSNotification *note) {
                    SRPermDragHelper *strongSelf = weakSelf;
                    if (!strongSelf || !strongSelf.panel) return;
                    NSRunningApplication *app = note.userInfo[NSWorkspaceApplicationKey];
                    NSString *bid = app ? (app.bundleIdentifier ?: @"") : @"";
                    if ([bid isEqualToString:@"com.apple.systempreferences"] || [bid isEqualToString:@"com.apple.Settings"]) {
                        placePanel();
                        [strongSelf.panel orderFrontRegardless];
                    } else {
                        [strongSelf.panel orderOut:nil];
                    }
                }];

    // Wait briefly for System Settings to come to front before placing & showing
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.45 * NSEC_PER_SEC)), dispatch_get_main_queue(), placePanel);
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(1.05 * NSEC_PER_SEC)), dispatch_get_main_queue(), placePanel);

    self.pollTimer = [NSTimer scheduledTimerWithTimeInterval:0.65
                                                      target:self
                                                    selector:@selector(pollGranted:)
                                                    userInfo:nil
                                                     repeats:YES];
}

@end

// Subclass WKWebView for the Remote Desktop window so Cmd+W / Cmd+Q / Cmd+0 go straight
// to the remote desktop JS instead of closing the local window or terminating 灵域.
@interface SRRemoteWKWebView : WKWebView
@end

@implementation SRRemoteWKWebView
- (BOOL)performKeyEquivalent:(NSEvent *)event {
    NSEventModifierFlags flags = event.modifierFlags & NSEventModifierFlagDeviceIndependentFlagsMask;
    BOOL hasCmd = (flags & NSEventModifierFlagCommand) != 0;
    BOOL hasCtrlOrOpt = (flags & (NSEventModifierFlagControl | NSEventModifierFlagOption)) != 0;
    if (hasCmd && !hasCtrlOrOpt) {
        NSString *chars = [event.charactersIgnoringModifiers lowercaseString];
        if ([chars isEqualToString:@"w"] || [chars isEqualToString:@"q"] || [chars isEqualToString:@"0"]) {
            [self keyDown:event];
            return YES;
        }
    }
    return [super performKeyEquivalent:event];
}
@end

@interface SRAppDelegate : NSObject <NSApplicationDelegate, NSWindowDelegate, NSPopoverDelegate, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate, NSUserNotificationCenterDelegate>
@property (strong) NSStatusItem *statusItem;
@property (strong) NSPopover *popover;
@property (strong) WKWebView *popoverWebView;
@property (assign) BOOL popoverLoaded;
@property (strong) NSWindow *mainWindow;
@property (strong) WKWebView *webView;
@property (assign) BOOL mainLoaded;
@property (assign) BOOL mainNavFinished;
@property (copy) NSString *pendingDockJS;
@property (strong) NSWindow *remoteDeskWindow;
@property (strong) WKWebView *remoteDeskWebView;
@property (strong) NSString *panelURL;
@property (strong) NSData *appIconData;
@property (strong) NSData *pendingTrayIconData;
@property (assign) int trayStatusMode;
@property (strong) id themeObserver;
@property (assign) BOOL autoShowOnLaunch;
@property (assign) NSRect preRemoteFrame;
@property (assign) BOOL hasPreRemoteFrame;
@property (strong) NSMutableDictionary<NSString *, NSWindow *> *remoteWindows;
@property (strong) NSMutableDictionary<NSValue *, NSDictionary *> *activeDownloads;
@property (assign) BOOL cleanupStarted;
@property (assign) BOOL cleanupDone;
@end

static SRAppDelegate *srDelegate = nil;

extern void srMacShouldTerminate(void);

@implementation SRAppDelegate

- (void)setupMainMenu {
    NSMenu *mainMenu = [[NSMenu alloc] init];
    NSMenuItem *appItem = [[NSMenuItem alloc] init];
    [mainMenu addItem:appItem];

    NSMenu *appMenu = [[NSMenu alloc] initWithTitle:@"灵域 · CloudRealm"];
    [appMenu addItemWithTitle:@"显示主窗口" action:@selector(showMainWindow:) keyEquivalent:@"0"];
    [appMenu addItem:[NSMenuItem separatorItem]];
    [appMenu addItemWithTitle:@"关闭当前窗口" action:@selector(performClose:) keyEquivalent:@"w"];
    [appMenu addItemWithTitle:@"退出 灵域" action:@selector(terminate:) keyEquivalent:@"q"];
    [appItem setSubmenu:appMenu];

    // Edit menu so Cmd+C / Cmd+V / Cmd+A work inside inputs and remote desktop
    NSMenuItem *editItem = [[NSMenuItem alloc] init];
    [mainMenu addItem:editItem];
    NSMenu *editMenu = [[NSMenu alloc] initWithTitle:@"编辑"];
    [editMenu addItemWithTitle:@"撤销" action:@selector(undo:) keyEquivalent:@"z"];
    [editMenu addItemWithTitle:@"剪切" action:@selector(cut:) keyEquivalent:@"x"];
    [editMenu addItemWithTitle:@"拷贝" action:@selector(copy:) keyEquivalent:@"c"];
    [editMenu addItemWithTitle:@"粘贴" action:@selector(paste:) keyEquivalent:@"v"];
    [editMenu addItemWithTitle:@"全选" action:@selector(selectAll:) keyEquivalent:@"a"];
    [editItem setSubmenu:editMenu];

    [NSApp setMainMenu:mainMenu];
}

// Every way to quit (Cmd-Q, Dock, logout, shutdown, SIGTERM) ends here. NSApp terminate calls exit() and never
// returns to Go, so wait for Go to restore proxy/TUN/DNS first (Go bounds the wait).
- (NSApplicationTerminateReply)applicationShouldTerminate:(NSApplication *)sender {
    (void)sender;
    if (self.cleanupDone) return NSTerminateNow;
    if (!self.cleanupStarted) {
        self.cleanupStarted = YES;
        if (self.mainWindow) [self.mainWindow orderOut:nil];
        srMacShouldTerminate();
    }
    return NSTerminateLater;
}

- (void)finishTerminate {
    if (self.cleanupDone) return;
    self.cleanupDone = YES;
    [NSApp replyToApplicationShouldTerminate:YES];
}

- (NSMenu *)applicationDockMenu:(NSApplication *)sender {
    (void)sender;
    NSMenu *dockMenu = [[NSMenu alloc] initWithTitle:@"灵域"];
    [dockMenu addItemWithTitle:@"显示主窗口" action:@selector(showMainWindow:) keyEquivalent:@""];
    [dockMenu addItemWithTitle:@"远程控制" action:@selector(dockOpenRemote:) keyEquivalent:@""];
    [dockMenu addItemWithTitle:@"检查更新…" action:@selector(dockCheckUpdate:) keyEquivalent:@""];
    return dockMenu;
}

- (void)runOrQueueMainJS:(NSString *)js {
    if (!js || js.length == 0) return;
    if (self.webView && self.mainNavFinished) {
        [self.webView evaluateJavaScript:js completionHandler:nil];
    } else {
        self.pendingDockJS = js;
    }
}

// WKWebView 的 iframe 切换不代表窗口失焦。只把远程窗口的真实键盘焦点传给顶栏。
- (void)syncRemoteWindowKey:(BOOL)key {
    NSString *script = key ? @"document.documentElement.dataset.windowKey='true'"
                           : @"document.documentElement.dataset.windowKey='false'";
    [self.remoteDeskWebView evaluateJavaScript:script completionHandler:nil];
}

- (void)windowDidBecomeKey:(NSNotification *)notification {
    if (notification.object == self.remoteDeskWindow) [self syncRemoteWindowKey:YES];
}

- (void)windowDidResignKey:(NSNotification *)notification {
    if (notification.object == self.remoteDeskWindow) [self syncRemoteWindowKey:NO];
}

- (void)webView:(WKWebView *)webView didFinishNavigation:(WKNavigation *)navigation {
    (void)navigation;
    if (webView == self.remoteDeskWebView) [self syncRemoteWindowKey:self.remoteDeskWindow.isKeyWindow];
    if (webView == self.webView) {
        self.mainNavFinished = YES;
        if (self.pendingDockJS && self.pendingDockJS.length > 0) {
            NSString *js = self.pendingDockJS;
            self.pendingDockJS = nil;
            [self.webView evaluateJavaScript:js completionHandler:nil];
        }
    }
}

- (void)webView:(WKWebView *)webView
    runOpenPanelWithParameters:(WKOpenPanelParameters *)parameters
              initiatedByFrame:(WKFrameInfo *)frame
             completionHandler:(void (^)(NSArray<NSURL *> * _Nullable URLs))completionHandler {
    (void)frame;
    NSOpenPanel *panel = [NSOpenPanel openPanel];
    panel.canChooseFiles = YES;
    panel.canChooseDirectories = parameters.allowsDirectories;
    panel.allowsMultipleSelection = parameters.allowsMultipleSelection;
    NSWindow *hostWin = webView.window ?: self.mainWindow;
    if (hostWin) {
        [panel beginSheetModalForWindow:hostWin completionHandler:^(NSModalResponse resp) {
            completionHandler(resp == NSModalResponseOK ? panel.URLs : nil);
        }];
    } else {
        NSModalResponse resp = [panel runModal];
        completionHandler(resp == NSModalResponseOK ? panel.URLs : nil);
    }
}

// Block accidental top-level file:// navigations (e.g. dropping a file outside the remote iframe)
- (void)webView:(WKWebView *)webView
    decidePolicyForNavigationAction:(WKNavigationAction *)navigationAction
                    decisionHandler:(void (^)(WKNavigationActionPolicy))decisionHandler {
    (void)webView;
    NSURL *u = navigationAction.request.URL;
    if (u && u.isFileURL && navigationAction.targetFrame.isMainFrame) {
        decisionHandler(WKNavigationActionPolicyCancel);
        return;
    }
    decisionHandler(WKNavigationActionPolicyAllow);
}

- (void)webView:(WKWebView *)webView
    decidePolicyForNavigationResponse:(WKNavigationResponse *)navigationResponse
                      decisionHandler:(void (^)(WKNavigationResponsePolicy))decisionHandler {
    (void)webView;
    BOOL wantsDownload = !navigationResponse.canShowMIMEType;
    if ([navigationResponse.response isKindOfClass:[NSHTTPURLResponse class]]) {
        NSHTTPURLResponse *httpResp = (NSHTTPURLResponse *)navigationResponse.response;
        NSString *cd = httpResp.allHeaderFields[@"Content-Disposition"];
        if (!cd) cd = httpResp.allHeaderFields[@"content-disposition"];
        if ([cd isKindOfClass:[NSString class]] && [[cd lowercaseString] containsString:@"attachment"]) {
            wantsDownload = YES;
        }
    }
    if (wantsDownload) {
        if (@available(macOS 11.3, *)) {
            decisionHandler(WKNavigationResponsePolicyDownload);
            return;
        }
        decisionHandler(WKNavigationResponsePolicyCancel);
        return;
    }
    decisionHandler(WKNavigationResponsePolicyAllow);
}

- (void)notifyDownloadToast:(WKWebView *)wv ok:(BOOL)ok text:(NSString *)text {
    WKWebView *target = wv ?: (self.remoteDeskWebView ?: self.webView);
    if (!target || !text) return;
    NSDictionary *payload = @{@"ok": @(ok), @"msg": text};
    NSData *json = [NSJSONSerialization dataWithJSONObject:payload options:0 error:nil];
    if (!json) return;
    NSString *jsonStr = [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding];
    if (!jsonStr) return;
    NSString *js = [NSString stringWithFormat:@"window.__srNativeDownloadEvent && window.__srNativeDownloadEvent(%@);", jsonStr];
    [target evaluateJavaScript:js completionHandler:nil];
}

- (void)webView:(WKWebView *)webView
    navigationResponse:(WKNavigationResponse *)navigationResponse
     didBecomeDownload:(WKDownload *)download API_AVAILABLE(macos(11.3)) {
    (void)navigationResponse;
    if (!self.activeDownloads) {
        self.activeDownloads = [NSMutableDictionary dictionary];
    }
    NSValue *key = [NSValue valueWithNonretainedObject:download];
    self.activeDownloads[key] = @{@"webView": webView ?: (id)[NSNull null]};
    download.delegate = self;
}

- (void)download:(WKDownload *)download
    decideDestinationUsingResponse:(NSURLResponse *)response
                 suggestedFilename:(NSString *)suggestedFilename
                 completionHandler:(void (^)(NSURL * _Nullable destination))completionHandler API_AVAILABLE(macos(11.3)) {
    (void)response;
    NSString *downloadsDir = [NSSearchPathForDirectoriesInDomains(NSDownloadsDirectory, NSUserDomainMask, YES) firstObject];
    if (!downloadsDir || downloadsDir.length == 0) {
        downloadsDir = [NSHomeDirectory() stringByAppendingPathComponent:@"Downloads"];
    }
    NSString *cleanName = [suggestedFilename lastPathComponent];
    if (!cleanName || cleanName.length == 0 || [cleanName isEqualToString:@"."] || [cleanName isEqualToString:@".."]) {
        cleanName = @"downloaded-file";
    }
    NSFileManager *fm = [NSFileManager defaultManager];
    NSString *ext = [cleanName pathExtension];
    NSString *stem = (ext.length > 0) ? [cleanName stringByDeletingPathExtension] : cleanName;
    NSString *destPath = [downloadsDir stringByAppendingPathComponent:cleanName];
    NSString *finalName = cleanName;
    for (int i = 1; i <= 999 && [fm fileExistsAtPath:destPath]; i++) {
        NSString *alt = (ext.length > 0)
            ? [NSString stringWithFormat:@"%@ (%d).%@", stem, i, ext]
            : [NSString stringWithFormat:@"%@ (%d)", stem, i];
        destPath = [downloadsDir stringByAppendingPathComponent:alt];
        finalName = alt;
    }
    NSValue *key = [NSValue valueWithNonretainedObject:download];
    NSDictionary *prev = self.activeDownloads[key];
    id wvObj = prev ? prev[@"webView"] : [NSNull null];
    self.activeDownloads[key] = @{@"webView": wvObj, @"name": finalName};
    completionHandler([NSURL fileURLWithPath:destPath]);
}

- (void)downloadDidFinish:(WKDownload *)download API_AVAILABLE(macos(11.3)) {
    NSValue *key = [NSValue valueWithNonretainedObject:download];
    NSDictionary *info = self.activeDownloads[key];
    [self.activeDownloads removeObjectForKey:key];
    WKWebView *wv = [info[@"webView"] isKindOfClass:[WKWebView class]] ? info[@"webView"] : nil;
    NSString *name = [info[@"name"] isKindOfClass:[NSString class]] ? info[@"name"] : @"文件";
    [self notifyDownloadToast:wv ok:YES text:[NSString stringWithFormat:@"已下载到本机「下载」目录：%@", name]];
}

- (void)download:(WKDownload *)download didFailWithError:(NSError *)error resumeData:(NSData *)resumeData API_AVAILABLE(macos(11.3)) {
    (void)resumeData;
    NSValue *key = [NSValue valueWithNonretainedObject:download];
    NSDictionary *info = self.activeDownloads[key];
    [self.activeDownloads removeObjectForKey:key];
    WKWebView *wv = [info[@"webView"] isKindOfClass:[WKWebView class]] ? info[@"webView"] : nil;
    NSString *name = [info[@"name"] isKindOfClass:[NSString class]] ? info[@"name"] : @"文件";
    NSString *reason = error.localizedDescription ?: @"下载中断";
    [self notifyDownloadToast:wv ok:NO text:[NSString stringWithFormat:@"下载 %@ 失败：%@", name, reason]];
}

- (void)dockOpenRemote:(id)sender {
    [self showMainWindow:sender];
    [self runOrQueueMainJS:@"window.switchTab && window.switchTab('remote');"];
}

- (void)dockCheckUpdate:(id)sender {
    [self showMainWindow:sender];
    [self runOrQueueMainJS:@"window.onBrandVerClick && window.onBrandVerClick();"];
}

- (void)notifyWebView:(WKWebView *)wv visible:(BOOL)visible {
    if (!wv) return;
    NSString *js = visible
        ? @"window.__srSetVisible && window.__srSetVisible(true);"
        : @"window.__srSetVisible && window.__srSetVisible(false);";
    [wv evaluateJavaScript:js completionHandler:nil];
}

- (void)ensureMainWebViewLoaded {
    if (self.mainLoaded || !self.webView || !self.panelURL || self.panelURL.length == 0) return;
    NSURL *u = [NSURL URLWithString:self.panelURL];
    if (u) {
        self.mainLoaded = YES;
        [self.webView loadRequest:[NSURLRequest requestWithURL:u]];
    }
}

- (void)ensurePopoverCreatedAndLoaded {
    if (!self.popover) {
        self.popover = [[NSPopover alloc] init];
        self.popover.contentSize = NSMakeSize(380, 560);
        self.popover.behavior = NSPopoverBehaviorTransient;
        self.popover.animates = YES;
        self.popover.delegate = self;

        WKWebViewConfiguration *popCfg = [[WKWebViewConfiguration alloc] init];
        popCfg.preferences.javaScriptCanOpenWindowsAutomatically = NO;
        self.popoverWebView = [[WKWebView alloc] initWithFrame:NSMakeRect(0, 0, 380, 560) configuration:popCfg];
        self.popoverWebView.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        NSViewController *popVC = [[NSViewController alloc] init];
        popVC.view = self.popoverWebView;
        self.popover.contentViewController = popVC;
    }
    if (!self.popoverLoaded && self.panelURL && self.panelURL.length > 0) {
        NSString *popStr = [self.panelURL stringByReplacingOccurrencesOfString:@"/panel?" withString:@"/popover?"];
        NSURL *popU = [NSURL URLWithString:popStr];
        if (popU) {
            self.popoverLoaded = YES;
            [self.popoverWebView loadRequest:[NSURLRequest requestWithURL:popU]];
        }
    }
}

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
    (void)notification;
    self.remoteWindows = [NSMutableDictionary dictionary];

    // Regular macOS desktop app: shows in Dock, Cmd+Tab, and opens a real resizable window
    [NSApp setActivationPolicy:NSApplicationActivationPolicyRegular];
    if (self.appIconData && self.appIconData.length > 0) {
        NSImage *dockImg = [[NSImage alloc] initWithData:self.appIconData];
        if (dockImg) {
            [NSApp setApplicationIconImage:dockImg];
        }
    }
    [self setupMainMenu];
    EventTypeSpec emergencyEvent = {kEventClassKeyboard, kEventHotKeyPressed};
    EventHotKeyID emergencyID = {'SRex', 1};
    static EventHotKeyRef emergencyRef;
    if (InstallApplicationEventHandler(emergencyHotKey, 1, &emergencyEvent, NULL, NULL)==noErr) {
        srRegisterEmergencyResult(RegisterEventHotKey(kVK_F12, controlKey|shiftKey, emergencyID, GetApplicationEventTarget(), 0, &emergencyRef)==noErr);
    }
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    [NSUserNotificationCenter defaultUserNotificationCenter].delegate = self;
#pragma clang diagnostic pop

    // 1. Always-visible macOS Menu Bar Cloud-C icon with 4-state live status color dot -> opens compact NSPopover
    self.statusItem = [[NSStatusBar systemStatusBar] statusItemWithLength:NSSquareStatusItemLength];
    self.statusItem.visible = YES;
    NSStatusBarButton *btn = self.statusItem.button;
    btn.target = self;
    btn.action = @selector(togglePopover:);
    btn.toolTip = @"灵域 · CloudRealm";
    [self renderStatusBarIcon];

    __weak SRAppDelegate *weakSelf = self;
    self.themeObserver = [[NSDistributedNotificationCenter defaultCenter]
        addObserverForName:@"AppleInterfaceThemeChangedNotification"
                    object:nil
                     queue:[NSOperationQueue mainQueue]
                usingBlock:^(NSNotification *note) {
                    (void)note;
                    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.15 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
                        SRAppDelegate *strongSelf = weakSelf;
                        if (strongSelf) {
                            [strongSelf renderStatusBarIcon];
                        }
                    });
                }];

    // 2. Independent Desktop Main Window (1080x720 spacious macOS window; webView loads lazily when shown)
    NSRect frame = NSMakeRect(0, 0, 1080, 720);
    NSWindowStyleMask style = NSWindowStyleMaskTitled |
                              NSWindowStyleMaskClosable |
                              NSWindowStyleMaskMiniaturizable |
                              NSWindowStyleMaskResizable |
                              NSWindowStyleMaskFullSizeContentView;
    self.mainWindow = [[NSWindow alloc] initWithContentRect:frame
                                                  styleMask:style
                                                    backing:NSBackingStoreBuffered
                                                      defer:YES];
    self.mainWindow.title = @"灵域 · CloudRealm";
    self.mainWindow.titleVisibility = NSWindowTitleHidden;
    self.mainWindow.titlebarAppearsTransparent = YES;
    self.mainWindow.movableByWindowBackground = NO;
    self.mainWindow.minSize = NSMakeSize(900, 620);
    self.mainWindow.collectionBehavior = NSWindowCollectionBehaviorFullScreenPrimary;
    self.mainWindow.releasedWhenClosed = NO;
    self.mainWindow.delegate = self;
    [self.mainWindow center];

    WKWebViewConfiguration *cfg = [[WKWebViewConfiguration alloc] init];
    cfg.preferences.javaScriptCanOpenWindowsAutomatically = NO;
    if (@available(macOS 10.12, *)) {
        cfg.mediaTypesRequiringUserActionForPlayback = WKAudiovisualMediaTypeNone;
    }
    if (@available(macOS 12.3, *)) {
        cfg.preferences.elementFullscreenEnabled = YES;
    }
    [cfg.userContentController addScriptMessageHandler:self name:@"srNative"];

    self.webView = [[WKWebView alloc] initWithFrame:self.mainWindow.contentView.bounds configuration:cfg];
    self.webView.navigationDelegate = self;
    self.webView.UIDelegate = self;
    self.webView.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    [self.mainWindow.contentView addSubview:self.webView];

    if (self.autoShowOnLaunch) {
        [self showMainWindow:nil];
    }
}

// JS -> Native bridge for native window dragging & titlebar double-click zoom
- (void)userContentController:(WKUserContentController *)userContentController
      didReceiveScriptMessage:(WKScriptMessage *)message {
    (void)userContentController;
    if (![message.name isEqualToString:@"srNative"]) return;
    if (![message.body isKindOfClass:[NSDictionary class]]) return;
    NSDictionary *dict = (NSDictionary *)message.body;
    NSString *action = dict[@"action"];
    if (![action isKindOfClass:[NSString class]]) return;

    NSWindow *targetWin = (message.webView == self.remoteDeskWebView && self.remoteDeskWindow) ? self.remoteDeskWindow : self.mainWindow;
    if ([action isEqualToString:@"drag"]) {
        NSEvent *ev = [NSApp currentEvent];
        if (ev && targetWin) {
            [targetWin performWindowDragWithEvent:ev];
        }
    } else if ([action isEqualToString:@"zoom"]) {
        if (targetWin) {
            [targetWin performZoom:nil];
        }
    } else if ([action isEqualToString:@"appearance"]) {
        NSString *mode = dict[@"mode"];
        NSAppearance *ap = nil;
        if ([mode isKindOfClass:[NSString class]]) {
            if ([mode isEqualToString:@"dark"]) {
                ap = [NSAppearance appearanceNamed:NSAppearanceNameDarkAqua];
            } else if ([mode isEqualToString:@"light"]) {
                ap = [NSAppearance appearanceNamed:NSAppearanceNameAqua];
            }
        }
        if (self.mainWindow) self.mainWindow.appearance = ap;
        if (self.remoteDeskWindow) self.remoteDeskWindow.appearance = ap;
        if (self.popover) self.popover.appearance = ap;
    }
}

// Clicking Dock icon reopens and focuses the main desktop window
- (BOOL)applicationShouldHandleReopen:(NSApplication *)sender hasVisibleWindows:(BOOL)flag {
    (void)sender;
    (void)flag;
    [self showMainWindow:nil];
    return YES;
}

// Clicking red close button on main window hides it and pauses JS polling (0 background CPU)
- (BOOL)windowShouldClose:(NSWindow *)sender {
    if (sender == self.mainWindow) {
        [self notifyWebView:self.webView visible:NO];
        [sender orderOut:nil];
        return NO;
    }
    return YES;
}

- (void)windowDidMiniaturize:(NSNotification *)notification {
    if (notification.object == self.mainWindow) {
        [self notifyWebView:self.webView visible:NO];
    }
}

- (void)windowDidDeminiaturize:(NSNotification *)notification {
    if (notification.object == self.mainWindow) {
        [self notifyWebView:self.webView visible:YES];
    }
}

- (void)windowWillClose:(NSNotification *)notification {
    NSWindow *w = notification.object;
    if (!w || w == self.mainWindow) return;
    if (w == self.remoteDeskWindow) {
        if (self.remoteDeskWebView) {
            [self.remoteDeskWebView.configuration.userContentController removeScriptMessageHandlerForName:@"srNative"];
            [self.remoteDeskWebView loadHTMLString:@"" baseURL:nil];
        }
        self.remoteDeskWindow.delegate = nil;
        self.remoteDeskWindow = nil;
        self.remoteDeskWebView = nil;
        srMacOnRemoteDeskClosed();
        return;
    }
    NSArray<NSString *> *keys = [self.remoteWindows allKeysForObject:w];
    for (NSString *k in keys) {
        [self.remoteWindows removeObjectForKey:k];
    }
}

- (void)popoverDidShow:(NSNotification *)notification {
    (void)notification;
    [self notifyWebView:self.popoverWebView visible:YES];
}

- (void)popoverDidClose:(NSNotification *)notification {
    (void)notification;
    [self notifyWebView:self.popoverWebView visible:NO];
}

- (void)togglePopover:(id)sender {
    (void)sender;
    if (!self.statusItem || !self.statusItem.button) return;
    [self ensurePopoverCreatedAndLoaded];
    if (self.popover.isShown) {
        [self.popover performClose:nil];
    } else {
        [self.popover showRelativeToRect:self.statusItem.button.bounds
                                  ofView:self.statusItem.button
                           preferredEdge:NSRectEdgeMinY];
        [self notifyWebView:self.popoverWebView visible:YES];
        [NSApp activateIgnoringOtherApps:YES];
    }
}

- (void)showMainWindow:(id)sender {
    (void)sender;
    if (self.popover && self.popover.isShown) {
        [self.popover performClose:nil];
    }
    if (!self.mainWindow) return;
    [self ensureMainWebViewLoaded];
    [self.mainWindow makeKeyAndOrderFront:nil];
    [self notifyWebView:self.webView visible:YES];
    [NSApp activateIgnoringOtherApps:YES];
}

- (void)openRemoteWindowWithURL:(NSString *)urlStr title:(NSString *)title {
    if (!urlStr || urlStr.length == 0) return;
    if (self.popover && self.popover.isShown) {
        [self.popover performClose:nil];
    }
    NSString *key = (title && title.length > 0) ? title : urlStr;
    NSWindow *existing = self.remoteWindows[key];
    if (existing) {
        [existing makeKeyAndOrderFront:nil];
        [NSApp activateIgnoringOtherApps:YES];
        return;
    }

    NSRect frame = NSMakeRect(0, 0, 1240, 780);
    NSWindowStyleMask style = NSWindowStyleMaskTitled |
                              NSWindowStyleMaskClosable |
                              NSWindowStyleMaskMiniaturizable |
                              NSWindowStyleMaskResizable;
    NSWindow *win = [[NSWindow alloc] initWithContentRect:frame
                                                styleMask:style
                                                  backing:NSBackingStoreBuffered
                                                    defer:NO];
    win.title = (title && title.length > 0) ? title : @"灵域 远程桌面";
    win.minSize = NSMakeSize(800, 520);
    win.collectionBehavior = NSWindowCollectionBehaviorFullScreenPrimary;
    win.releasedWhenClosed = NO;
    win.delegate = self;
    [win center];

    WKWebViewConfiguration *cfg = [[WKWebViewConfiguration alloc] init];
    if (@available(macOS 10.12, *)) {
        cfg.mediaTypesRequiringUserActionForPlayback = WKAudiovisualMediaTypeNone;
    }
    WKWebView *wv = [[SRRemoteWKWebView alloc] initWithFrame:win.contentView.bounds configuration:cfg];
    wv.navigationDelegate = self;
    wv.UIDelegate = self;
    wv.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    [win.contentView addSubview:wv];

    NSURL *u = [NSURL URLWithString:urlStr];
    if (u) {
        [wv loadRequest:[NSURLRequest requestWithURL:u]];
    }

    self.remoteWindows[key] = win;
    [win makeKeyAndOrderFront:nil];
    [NSApp activateIgnoringOtherApps:YES];
}

- (void)renderStatusBarIcon {
    if (!self.statusItem || !self.statusItem.button) return;
    int mode = self.trayStatusMode;
    NSStatusBarButton *btn = self.statusItem.button;
    __weak NSStatusBarButton *weakBtn = btn;

    // Retina vector rendering of 灵域 Cloud-C emblem with 4-state colored status dot:
    // Evaluates active drawing appearance INSIDE drawingHandler so multi-monitor & wallpaper changes stay crisp!
    // mode 3 = Red (#FF5B5B)   — actively being remotely controlled (with soft alert halo)
    // mode 2 = Green (#2CE2A2) — proxy / acceleration online
    // mode 1 = Blue (#4FB3D9)  — proxy standby, built-in mesh online
    // mode 0 = Gray (#8E9BA6)  — standby
    NSImage *img = [NSImage imageWithSize:NSMakeSize(19.0, 19.0) flipped:NO drawingHandler:^BOOL(NSRect dstRect) {
        (void)dstRect;
        NSAppearance *ap = nil;
        if (@available(macOS 11.0, *)) {
            ap = [NSAppearance currentDrawingAppearance];
        }
        if (!ap) {
            NSStatusBarButton *sb = weakBtn;
            ap = sb ? sb.effectiveAppearance : [NSApp effectiveAppearance];
        }
        BOOL isDarkBar = [ap bestMatchFromAppearancesWithNames:@[NSAppearanceNameAqua, NSAppearanceNameDarkAqua]] == NSAppearanceNameDarkAqua;
        const CGFloat sc = 0.475;
        CGFloat (^sx)(CGFloat) = ^CGFloat(CGFloat v) { return 9.5 + (v - 24.5) * sc; };
        CGFloat (^sy)(CGFloat) = ^CGFloat(CGFloat v) { return 9.5 + (21.075 - v) * sc; };

        NSColor *cloudStroke = isDarkBar
            ? [NSColor colorWithSRGBRed:1.0 green:1.0 blue:1.0 alpha:(mode == 0 ? 0.62 : 0.96)]
            : [NSColor colorWithSRGBRed:0.10 green:0.16 blue:0.22 alpha:(mode == 0 ? 0.56 : 0.92)];

        NSBezierPath *cloud = [NSBezierPath bezierPath];
        [cloud moveToPoint:NSMakePoint(sx(33.5), sy(31.5))];
        [cloud lineToPoint:NSMakePoint(sx(17.2), sy(31.5))];
        [cloud appendBezierPathWithArcWithCenter:NSMakePoint(sx(17.2), sy(24.3))
                                          radius:(7.2 * sc)
                                      startAngle:270.0
                                        endAngle:98.8
                                       clockwise:YES];
        [cloud appendBezierPathWithArcWithCenter:NSMakePoint(sx(25.25), sy(20.25))
                                          radius:(9.6 * sc)
                                      startAngle:161.6
                                        endAngle:16.7
                                       clockwise:YES];
        cloud.lineWidth = 2.05;
        cloud.lineCapStyle = NSLineCapStyleRound;
        cloud.lineJoinStyle = NSLineJoinStyleRound;
        [cloudStroke setStroke];
        [cloud stroke];

        NSColor *dotColor = nil;
        if (mode == 3) {
            dotColor = [NSColor colorWithSRGBRed:1.0 green:0.35 blue:0.35 alpha:1.0];
        } else if (mode == 2) {
            dotColor = isDarkBar
                ? [NSColor colorWithSRGBRed:0.17 green:0.89 blue:0.64 alpha:1.0]
                : [NSColor colorWithSRGBRed:0.06 green:0.72 blue:0.50 alpha:1.0];
        } else if (mode == 1) {
            dotColor = isDarkBar
                ? [NSColor colorWithSRGBRed:0.31 green:0.70 blue:0.85 alpha:1.0]
                : [NSColor colorWithSRGBRed:0.01 green:0.52 blue:0.78 alpha:1.0];
        } else {
            dotColor = isDarkBar
                ? [NSColor colorWithSRGBRed:0.58 green:0.64 blue:0.70 alpha:0.88]
                : [NSColor colorWithSRGBRed:0.42 green:0.48 blue:0.54 alpha:0.85];
        }

        NSPoint dotCenter = NSMakePoint(sx(34.2), sy(24.5));
        if (mode == 3) {
            CGFloat haloR = 3.6;
            NSBezierPath *halo = [NSBezierPath bezierPathWithOvalInRect:NSMakeRect(dotCenter.x - haloR, dotCenter.y - haloR, haloR * 2.0, haloR * 2.0)];
            [[NSColor colorWithSRGBRed:1.0 green:0.35 blue:0.35 alpha:0.34] setFill];
            [halo fill];
        }
        CGFloat dotR = 2.45;
        NSBezierPath *dot = [NSBezierPath bezierPathWithOvalInRect:NSMakeRect(dotCenter.x - dotR, dotCenter.y - dotR, dotR * 2.0, dotR * 2.0)];
        [dotColor setFill];
        [dot fill];
        return YES;
    }];
    img.template = NO;
    btn.image = img;
    self.statusItem.visible = YES;
}

- (void)updateStatusMode:(int)mode {
    self.trayStatusMode = mode;
    [self renderStatusBarIcon];
}

- (void)updateIconBytes:(NSData *)data {
    if (data && data.length > 0) {
        self.pendingTrayIconData = data;
    }
    [self renderStatusBarIcon];
}

- (void)updateTooltip:(NSString *)tip {
    if (!self.statusItem || !self.statusItem.button) return;
    self.statusItem.button.toolTip = tip;
}

- (void)openRemoteDeskWithURL:(NSString *)urlStr title:(NSString *)title {
    if (!urlStr || urlStr.length == 0) return;
    if (self.popover && self.popover.isShown) {
        [self.popover performClose:nil];
    }
    NSString *winTitle = (title && title.length > 0) ? title : @"远程桌面";
    if (self.remoteDeskWindow) {
        self.remoteDeskWindow.title = winTitle;
        if (self.remoteDeskWindow.isMiniaturized) {
            [self.remoteDeskWindow deminiaturize:nil];
        }
        [self.remoteDeskWindow makeKeyAndOrderFront:nil];
        [NSApp activateIgnoringOtherApps:YES];
        return;
    }

    NSScreen *scr = (self.mainWindow && self.mainWindow.screen) ? self.mainWindow.screen : [NSScreen mainScreen];
    NSRect vf = scr ? scr.visibleFrame : NSMakeRect(0, 0, 1440, 900);
    CGFloat tw = floor(vf.size.width * 0.90);
    CGFloat th = floor(vf.size.height * 0.90);
    if (tw < 1180) tw = MIN(vf.size.width, 1180);
    if (th < 740) th = MIN(vf.size.height, 740);
    NSRect target = NSMakeRect(
        vf.origin.x + floor((vf.size.width - tw) / 2.0),
        vf.origin.y + floor((vf.size.height - th) / 2.0),
        tw, th);
    // Start slightly smaller around center and bloom outward toward all 4 corners
    CGFloat sw = floor(tw * 0.78);
    CGFloat sh = floor(th * 0.78);
    NSRect startRect = NSMakeRect(
        NSMidX(target) - floor(sw / 2.0),
        NSMidY(target) - floor(sh / 2.0),
        sw, sh);

    NSWindowStyleMask style = NSWindowStyleMaskTitled |
                              NSWindowStyleMaskClosable |
                              NSWindowStyleMaskMiniaturizable |
                              NSWindowStyleMaskResizable |
                              NSWindowStyleMaskFullSizeContentView;
    NSWindow *win = [[NSWindow alloc] initWithContentRect:startRect
                                                styleMask:style
                                                  backing:NSBackingStoreBuffered
                                                    defer:NO];
    win.title = winTitle;
    win.titleVisibility = NSWindowTitleHidden;
    win.titlebarAppearsTransparent = YES;
    win.movableByWindowBackground = NO;
    win.minSize = NSMakeSize(860, 560);
    win.collectionBehavior = NSWindowCollectionBehaviorFullScreenPrimary;
    win.releasedWhenClosed = NO;
    win.delegate = self;
    if (self.mainWindow && self.mainWindow.appearance) {
        win.appearance = self.mainWindow.appearance;
    }

    WKWebViewConfiguration *cfg = [[WKWebViewConfiguration alloc] init];
    cfg.preferences.javaScriptCanOpenWindowsAutomatically = NO;
    if (@available(macOS 10.12, *)) {
        cfg.mediaTypesRequiringUserActionForPlayback = WKAudiovisualMediaTypeNone;
    }
    if (@available(macOS 12.3, *)) {
        cfg.preferences.elementFullscreenEnabled = YES;
    }
    [cfg.userContentController addScriptMessageHandler:self name:@"srNative"];

    WKWebView *wv = [[SRRemoteWKWebView alloc] initWithFrame:win.contentView.bounds configuration:cfg];
    wv.navigationDelegate = self;
    wv.UIDelegate = self;
    wv.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    [win.contentView addSubview:wv];

    NSURL *u = [NSURL URLWithString:urlStr];
    if (u) {
        [wv loadRequest:[NSURLRequest requestWithURL:u]];
    }

    self.remoteDeskWindow = win;
    self.remoteDeskWebView = wv;
    win.alphaValue = 0.0;
    [win makeKeyAndOrderFront:nil];
    [NSApp activateIgnoringOtherApps:YES];

    [NSAnimationContext runAnimationGroup:^(NSAnimationContext *ctx) {
        ctx.duration = 0.28;
        ctx.timingFunction = [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionEaseOut];
        [[win animator] setFrame:target display:YES];
        [[win animator] setAlphaValue:1.0];
    } completionHandler:nil];
}

- (void)applyMainWindowMode:(NSString *)mode {
    if (!mode) return;
    if ([mode isEqualToString:@"remoteFullscreen"]) {
        if (self.remoteDeskWindow) {
            [self.remoteDeskWindow toggleFullScreen:nil];
        } else if (self.mainWindow) {
            [self.mainWindow toggleFullScreen:nil];
        }
        return;
    }
    if (!self.mainWindow) return;
    BOOL isFS = (self.mainWindow.styleMask & NSWindowStyleMaskFullScreen) != 0;
    if ([mode isEqualToString:@"toggleFullscreen"]) {
        [self.mainWindow toggleFullScreen:nil];
    } else if ([mode isEqualToString:@"enterRemote"]) {
        if (!isFS) {
            if (!self.hasPreRemoteFrame) {
                self.preRemoteFrame = self.mainWindow.frame;
                self.hasPreRemoteFrame = YES;
            }
            NSScreen *scr = self.mainWindow.screen ?: [NSScreen mainScreen];
            if (scr) {
                NSRect cur = self.mainWindow.frame;
                NSRect vf = scr.visibleFrame;
                CGFloat w = floor(vf.size.width * 0.94);
                CGFloat h = floor(vf.size.height * 0.94);
                if (w < 1200) w = vf.size.width;
                if (h < 760) h = vf.size.height;
                // Expand symmetrically outward from the current window center toward all 4 corners
                CGFloat cx = NSMidX(cur);
                CGFloat cy = NSMidY(cur);
                CGFloat x = floor(cx - w / 2.0);
                CGFloat y = floor(cy - h / 2.0);
                if (x < vf.origin.x) x = vf.origin.x;
                if (y < vf.origin.y) y = vf.origin.y;
                if (x + w > NSMaxX(vf)) x = NSMaxX(vf) - w;
                if (y + h > NSMaxY(vf)) y = NSMaxY(vf) - h;
                NSRect target = NSMakeRect(x, y, w, h);
                [NSAnimationContext runAnimationGroup:^(NSAnimationContext *ctx) {
                    ctx.duration = 0.30;
                    ctx.timingFunction = [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionEaseOut];
                    [[self.mainWindow animator] setFrame:target display:YES];
                } completionHandler:nil];
            }
        }
    } else if ([mode isEqualToString:@"exitRemote"]) {
        if (isFS) {
            [self.mainWindow toggleFullScreen:nil];
        }
        if (self.hasPreRemoteFrame) {
            NSRect restore = self.preRemoteFrame;
            self.hasPreRemoteFrame = NO;
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)((isFS ? 0.45 : 0.01) * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
                if (self.mainWindow && (self.mainWindow.styleMask & NSWindowStyleMaskFullScreen) == 0) {
                    [NSAnimationContext runAnimationGroup:^(NSAnimationContext *ctx) {
                        ctx.duration = 0.24;
                        ctx.timingFunction = [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionEaseInEaseOut];
                        [[self.mainWindow animator] setFrame:restore display:YES];
                    } completionHandler:nil];
                }
            });
        }
    }
}

#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
- (BOOL)userNotificationCenter:(NSUserNotificationCenter *)center shouldPresentNotification:(NSUserNotification *)notification {
    (void)center;
    (void)notification;
    return YES;
}

- (void)userNotificationCenter:(NSUserNotificationCenter *)center didActivateNotification:(NSUserNotification *)notification {
    (void)center;
    (void)notification;
    [self showMainWindow:nil];
}
#pragma clang diagnostic pop

@end

void sr_mac_start(const char *panelURL, const void *iconBytes, int iconLen, const void *appIconBytes, int appIconLen, int autoShow) {
    @autoreleasepool {
        [NSApplication sharedApplication];
        srDelegate = [[SRAppDelegate alloc] init];
        srDelegate.autoShowOnLaunch = (autoShow != 0);
        if (panelURL) {
            srDelegate.panelURL = [NSString stringWithUTF8String:panelURL];
        }
        if (appIconBytes && appIconLen > 0) {
            srDelegate.appIconData = [NSData dataWithBytes:appIconBytes length:(NSUInteger)appIconLen];
            NSImage *dockImg = [[NSImage alloc] initWithData:srDelegate.appIconData];
            if (dockImg) {
                [NSApp setApplicationIconImage:dockImg];
            }
        }
        [NSApp setDelegate:srDelegate];
        if (iconBytes && iconLen > 0) {
            NSData *data = [NSData dataWithBytes:iconBytes length:(NSUInteger)iconLen];
            srDelegate.pendingTrayIconData = data;
            dispatch_async(dispatch_get_main_queue(), ^{
                [srDelegate updateIconBytes:data];
            });
        }
        [NSApp run];
    }
}

void sr_mac_set_icon(const void *iconBytes, int iconLen) {
    if (!iconBytes || iconLen <= 0) return;
    @autoreleasepool {
        NSData *data = [NSData dataWithBytes:iconBytes length:(NSUInteger)iconLen];
        dispatch_async(dispatch_get_main_queue(), ^{
            if (srDelegate) {
                [srDelegate updateIconBytes:data];
            }
        });
    }
}

void sr_mac_set_status_mode(int mode) {
    @autoreleasepool {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (srDelegate) {
                [srDelegate updateStatusMode:mode];
            }
        });
    }
}

void sr_mac_set_tooltip(const char *tip) {
    if (!tip) return;
    @autoreleasepool {
        NSString *s = [NSString stringWithUTF8String:tip];
        dispatch_async(dispatch_get_main_queue(), ^{
            if (srDelegate) {
                [srDelegate updateTooltip:s];
            }
        });
    }
}

void sr_mac_open_remote_window(const char *urlStr, const char *title) {
    if (!urlStr) return;
    @autoreleasepool {
        NSString *u = [NSString stringWithUTF8String:urlStr];
        NSString *t = title ? [NSString stringWithUTF8String:title] : @"灵域 远程桌面";
        dispatch_async(dispatch_get_main_queue(), ^{
            if (srDelegate) {
                [srDelegate openRemoteWindowWithURL:u title:t];
            }
        });
    }
}

void sr_mac_show_popover(void) {
    @autoreleasepool {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (srDelegate) {
                [srDelegate showMainWindow:nil];
            }
        });
    }
}

void sr_mac_open_remote_desk(const char *urlStr, const char *title) {
    if (!urlStr) return;
    @autoreleasepool {
        NSString *u = [NSString stringWithUTF8String:urlStr];
        NSString *t = title ? [NSString stringWithUTF8String:title] : @"远程桌面";
        dispatch_async(dispatch_get_main_queue(), ^{
            if (srDelegate) {
                [srDelegate openRemoteDeskWithURL:u title:t];
            }
        });
    }
}

void sr_mac_set_remote_desk_title(const char *title) {
    if (!title) return;
    @autoreleasepool {
        NSString *t = [NSString stringWithUTF8String:title];
        dispatch_async(dispatch_get_main_queue(), ^{
            if (srDelegate && srDelegate.remoteDeskWindow) {
                srDelegate.remoteDeskWindow.title = t;
            }
        });
    }
}

void sr_mac_close_remote_desk(void) {
    @autoreleasepool {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (srDelegate && srDelegate.remoteDeskWindow) {
                [srDelegate.remoteDeskWindow close];
            }
        });
    }
}

void sr_mac_window_mode(const char *mode) {
    if (!mode) return;
    @autoreleasepool {
        NSString *m = [NSString stringWithUTF8String:mode];
        dispatch_async(dispatch_get_main_queue(), ^{
            if (srDelegate) {
                [srDelegate applyMainWindowMode:m];
            }
        });
    }
}

void sr_mac_show_perm_drag_helper(const char *kind, const char *appPath) {
    @autoreleasepool {
        NSString *k = kind ? [NSString stringWithUTF8String:kind] : @"screen";
        NSString *p = appPath ? [NSString stringWithUTF8String:appPath] : @"";
        dispatch_async(dispatch_get_main_queue(), ^{
            if (!gPermHelper) {
                gPermHelper = [[SRPermDragHelper alloc] init];
            }
            NSImage *icon = nil;
            if (srDelegate && srDelegate.appIconData && srDelegate.appIconData.length > 0) {
                icon = [[NSImage alloc] initWithData:srDelegate.appIconData];
            }
            [gPermHelper showForKind:k appPath:p appIcon:icon];
        });
    }
}

void sr_mac_hide_perm_drag_helper(void) {
    @autoreleasepool {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (gPermHelper) {
                [gPermHelper dismiss:nil];
            }
        });
    }
}

void sr_mac_notify(const char *title, const char *body) {
    if (!title || !body) return;
    @autoreleasepool {
        NSString *t = [NSString stringWithUTF8String:title] ?: @"灵域 · CloudRealm";
        NSString *b = [NSString stringWithUTF8String:body] ?: @"";
        dispatch_async(dispatch_get_main_queue(), ^{
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
            NSUserNotification *n = [[NSUserNotification alloc] init];
            n.title = t;
            n.informativeText = b;
            n.soundName = NSUserNotificationDefaultSoundName;
            [[NSUserNotificationCenter defaultUserNotificationCenter] deliverNotification:n];
#pragma clang diagnostic pop
        });
    }
}

void sr_mac_terminate_ready(void) {
    @autoreleasepool {
        // AppKit spins a modal run loop while waiting for the reply.
        [srDelegate performSelectorOnMainThread:@selector(finishTerminate)
                                     withObject:nil
                                  waitUntilDone:NO
                                          modes:@[NSDefaultRunLoopMode, NSModalPanelRunLoopMode, NSEventTrackingRunLoopMode]];
    }
}

// Sends the normal "quit" request to a GUI app; returns 0 when the pid is not a running app.
int sr_mac_quit_app(int pid) {
    @autoreleasepool {
        NSRunningApplication *app = [NSRunningApplication runningApplicationWithProcessIdentifier:(pid_t)pid];
        return (app && [app terminate]) ? 1 : 0;
    }
}

void sr_mac_stop(void) {
    @autoreleasepool {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (srDelegate && srDelegate.mainWindow) {
                [srDelegate.mainWindow orderOut:nil];
            }
            [NSApp terminate:nil];
        });
    }
}
