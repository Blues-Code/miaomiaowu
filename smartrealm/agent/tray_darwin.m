//go:build darwin

#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>
#import <QuartzCore/QuartzCore.h>

@interface SRAppDelegate : NSObject <NSApplicationDelegate, NSWindowDelegate, NSPopoverDelegate, WKScriptMessageHandler>
@property (strong) NSStatusItem *statusItem;
@property (strong) NSPopover *popover;
@property (strong) WKWebView *popoverWebView;
@property (assign) BOOL popoverLoaded;
@property (strong) NSWindow *mainWindow;
@property (strong) WKWebView *webView;
@property (assign) BOOL mainLoaded;
@property (strong) NSString *panelURL;
@property (assign) BOOL autoShowOnLaunch;
@property (assign) NSRect preRemoteFrame;
@property (assign) BOOL hasPreRemoteFrame;
@property (strong) NSMutableDictionary<NSString *, NSWindow *> *remoteWindows;
@end

static SRAppDelegate *srDelegate = nil;

@implementation SRAppDelegate

- (void)setupMainMenu {
    NSMenu *mainMenu = [[NSMenu alloc] init];
    NSMenuItem *appItem = [[NSMenuItem alloc] init];
    [mainMenu addItem:appItem];

    NSMenu *appMenu = [[NSMenu alloc] initWithTitle:@"SmartRealm"];
    [appMenu addItemWithTitle:@"显示主窗口" action:@selector(showMainWindow:) keyEquivalent:@"0"];
    [appMenu addItem:[NSMenuItem separatorItem]];
    [appMenu addItemWithTitle:@"关闭当前窗口" action:@selector(performClose:) keyEquivalent:@"w"];
    [appMenu addItemWithTitle:@"退出 SmartRealm" action:@selector(terminate:) keyEquivalent:@"q"];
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
    [self setupMainMenu];

    // 1. Classic independent Menu Bar S icon -> lazily creates compact NSPopover on first click
    self.statusItem = [[NSStatusBar systemStatusBar] statusItemWithLength:NSVariableStatusItemLength];
    NSStatusBarButton *btn = self.statusItem.button;
    btn.target = self;
    btn.action = @selector(togglePopover:);
    btn.toolTip = @"SmartRealm";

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
    self.mainWindow.title = @"SmartRealm";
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

    if ([action isEqualToString:@"drag"]) {
        NSEvent *ev = [NSApp currentEvent];
        if (ev && self.mainWindow) {
            [self.mainWindow performWindowDragWithEvent:ev];
        }
    } else if ([action isEqualToString:@"zoom"]) {
        if (self.mainWindow) {
            [self.mainWindow performZoom:nil];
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
    win.title = (title && title.length > 0) ? title : @"SmartRealm 远程桌面";
    win.minSize = NSMakeSize(800, 520);
    win.collectionBehavior = NSWindowCollectionBehaviorFullScreenPrimary;
    win.releasedWhenClosed = NO;
    win.delegate = self;
    [win center];

    WKWebViewConfiguration *cfg = [[WKWebViewConfiguration alloc] init];
    if (@available(macOS 10.12, *)) {
        cfg.mediaTypesRequiringUserActionForPlayback = WKAudiovisualMediaTypeNone;
    }
    WKWebView *wv = [[WKWebView alloc] initWithFrame:win.contentView.bounds configuration:cfg];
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

- (void)updateIconBytes:(NSData *)data {
    if (!self.statusItem || !self.statusItem.button) return;
    NSImage *img = [[NSImage alloc] initWithData:data];
    if (!img) return;
    [img setSize:NSMakeSize(18, 18)];
    img.template = NO;
    self.statusItem.button.image = img;
}

- (void)updateTooltip:(NSString *)tip {
    if (!self.statusItem || !self.statusItem.button) return;
    self.statusItem.button.toolTip = tip;
}

- (void)applyMainWindowMode:(NSString *)mode {
    if (!self.mainWindow || !mode) return;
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

@end

void sr_mac_start(const char *panelURL, const void *iconBytes, int iconLen, int autoShow) {
    @autoreleasepool {
        [NSApplication sharedApplication];
        srDelegate = [[SRAppDelegate alloc] init];
        srDelegate.autoShowOnLaunch = (autoShow != 0);
        if (panelURL) {
            srDelegate.panelURL = [NSString stringWithUTF8String:panelURL];
        }
        [NSApp setDelegate:srDelegate];
        if (iconBytes && iconLen > 0) {
            NSData *data = [NSData dataWithBytes:iconBytes length:(NSUInteger)iconLen];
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
        NSString *t = title ? [NSString stringWithUTF8String:title] : @"SmartRealm 远程桌面";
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
