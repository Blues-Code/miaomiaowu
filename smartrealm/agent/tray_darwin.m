//go:build darwin

#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>

@interface SRAppDelegate : NSObject <NSApplicationDelegate, NSWindowDelegate>
@property (strong) NSStatusItem *statusItem;
@property (strong) NSWindow *mainWindow;
@property (strong) WKWebView *webView;
@property (strong) NSString *panelURL;
@property (assign) BOOL autoShowOnLaunch;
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
    [appMenu addItemWithTitle:@"隐藏窗口" action:@selector(hideMainWindow:) keyEquivalent:@"w"];
    [appMenu addItemWithTitle:@"退出 SmartRealm" action:@selector(terminate:) keyEquivalent:@"q"];
    [appItem setSubmenu:appMenu];

    // Edit menu so Cmd+C / Cmd+V / Cmd+A work inside activation & search inputs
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

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
    (void)notification;
    // Regular macOS desktop app: shows in Dock, Cmd+Tab, and opens a real resizable window
    [NSApp setActivationPolicy:NSApplicationActivationPolicyRegular];
    [self setupMainMenu];

    // Menu bar quick-access S icon
    self.statusItem = [[NSStatusBar systemStatusBar] statusItemWithLength:NSVariableStatusItemLength];
    NSStatusBarButton *btn = self.statusItem.button;
    btn.target = self;
    btn.action = @selector(toggleMainWindow:);
    btn.toolTip = @"SmartRealm";

    // Native landscape desktop application window (UU Remote / native macOS unified style)
    NSRect frame = NSMakeRect(0, 0, 940, 640);
    NSWindowStyleMask style = NSWindowStyleMaskTitled |
                              NSWindowStyleMaskClosable |
                              NSWindowStyleMaskMiniaturizable |
                              NSWindowStyleMaskResizable |
                              NSWindowStyleMaskFullSizeContentView;
    self.mainWindow = [[NSWindow alloc] initWithContentRect:frame
                                                  styleMask:style
                                                    backing:NSBackingStoreBuffered
                                                      defer:NO];
    self.mainWindow.title = @"SmartRealm";
    self.mainWindow.titleVisibility = NSWindowTitleHidden;
    self.mainWindow.titlebarAppearsTransparent = YES;
    self.mainWindow.movableByWindowBackground = YES;
    self.mainWindow.minSize = NSMakeSize(780, 520);
    self.mainWindow.maxSize = NSMakeSize(1440, 1000);
    self.mainWindow.releasedWhenClosed = NO;
    self.mainWindow.delegate = self;
    [self.mainWindow center];

    WKWebViewConfiguration *cfg = [[WKWebViewConfiguration alloc] init];
    cfg.preferences.javaScriptCanOpenWindowsAutomatically = NO;
    self.webView = [[WKWebView alloc] initWithFrame:self.mainWindow.contentView.bounds configuration:cfg];
    self.webView.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    [self.mainWindow.contentView addSubview:self.webView];

    if (self.panelURL && self.panelURL.length > 0) {
        NSURL *u = [NSURL URLWithString:self.panelURL];
        if (u) {
            [self.webView loadRequest:[NSURLRequest requestWithURL:u]];
        }
    }

    if (self.autoShowOnLaunch) {
        [self showMainWindow:nil];
    }
}

// Clicking Dock icon reopens and focuses the main window
- (BOOL)applicationShouldHandleReopen:(NSApplication *)sender hasVisibleWindows:(BOOL)flag {
    (void)sender;
    (void)flag;
    [self showMainWindow:nil];
    return YES;
}

// Clicking the red close button hides to menu bar / Dock instead of killing the VPN
- (BOOL)windowShouldClose:(NSWindow *)sender {
    [sender orderOut:nil];
    return NO;
}

- (void)showMainWindow:(id)sender {
    (void)sender;
    if (!self.mainWindow) return;
    [self.mainWindow makeKeyAndOrderFront:nil];
    [NSApp activateIgnoringOtherApps:YES];
}

- (void)hideMainWindow:(id)sender {
    (void)sender;
    if (self.mainWindow) {
        [self.mainWindow orderOut:nil];
    }
}

- (void)toggleMainWindow:(id)sender {
    (void)sender;
    if (!self.mainWindow) return;
    if (self.mainWindow.isVisible && self.mainWindow.isKeyWindow) {
        [self.mainWindow orderOut:nil];
    } else {
        [self showMainWindow:nil];
    }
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

void sr_mac_show_popover(void) {
    @autoreleasepool {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (srDelegate) {
                [srDelegate showMainWindow:nil];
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
