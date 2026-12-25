//go:build darwin

#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>

@interface SRPopoverDelegate : NSObject <NSApplicationDelegate, NSPopoverDelegate>
@property (strong) NSStatusItem *statusItem;
@property (strong) NSPopover *popover;
@property (strong) WKWebView *webView;
@property (strong) NSString *panelURL;
@property (strong) id eventMonitor;
@end

static SRPopoverDelegate *srDelegate = nil;

@implementation SRPopoverDelegate

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
    (void)notification;
    // Accessory policy: no Dock icon, lives cleanly in macOS menu bar
    [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];

    self.statusItem = [[NSStatusBar systemStatusBar] statusItemWithLength:NSVariableStatusItemLength];
    NSStatusBarButton *btn = self.statusItem.button;
    btn.target = self;
    btn.action = @selector(togglePopover:);
    btn.toolTip = @"SmartRealm";

    NSViewController *vc = [[NSViewController alloc] init];
    WKWebViewConfiguration *cfg = [[WKWebViewConfiguration alloc] init];
    cfg.preferences.javaScriptCanOpenWindowsAutomatically = NO;

    self.webView = [[WKWebView alloc] initWithFrame:NSMakeRect(0, 0, 368, 540) configuration:cfg];
    [self.webView setValue:@(NO) forKey:@"drawsBackground"];
    vc.view = self.webView;

    self.popover = [[NSPopover alloc] init];
    self.popover.contentSize = NSMakeSize(368, 540);
    self.popover.behavior = NSPopoverBehaviorTransient;
    self.popover.animates = YES;
    self.popover.contentViewController = vc;
    self.popover.delegate = self;

    if (self.panelURL && self.panelURL.length > 0) {
        NSURL *u = [NSURL URLWithString:self.panelURL];
        if (u) {
            [self.webView loadRequest:[NSURLRequest requestWithURL:u]];
        }
    }
}

- (void)togglePopover:(id)sender {
    (void)sender;
    if (self.popover.isShown) {
        [self closePopover];
    } else {
        NSStatusBarButton *btn = self.statusItem.button;
        if (!btn) return;
        [NSApp activateIgnoringOtherApps:YES];
        [self.popover showRelativeToRect:btn.bounds ofView:btn preferredEdge:NSRectEdgeMinY];
        // Close popover if user clicks outside anywhere on screen
        __weak SRPopoverDelegate *weakSelf = self;
        if (!self.eventMonitor) {
            self.eventMonitor = [NSEvent addGlobalMonitorForEventsMatchingMask:(NSEventMaskLeftMouseDown | NSEventMaskRightMouseDown)
                                                                       handler:^(NSEvent *event) {
                (void)event;
                SRPopoverDelegate *strongSelf = weakSelf;
                if (strongSelf && strongSelf.popover.isShown) {
                    [strongSelf closePopover];
                }
            }];
        }
    }
}

- (void)closePopover {
    [self.popover performClose:nil];
    if (self.eventMonitor) {
        [NSEvent removeMonitor:self.eventMonitor];
        self.eventMonitor = nil;
    }
}

- (void)popoverDidClose:(NSNotification *)notification {
    (void)notification;
    if (self.eventMonitor) {
        [NSEvent removeMonitor:self.eventMonitor];
        self.eventMonitor = nil;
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
        srDelegate = [[SRPopoverDelegate alloc] init];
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
        if (autoShow) {
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(450 * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
                if (srDelegate && !srDelegate.popover.isShown) {
                    [srDelegate togglePopover:nil];
                }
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

void sr_mac_stop(void) {
    @autoreleasepool {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (srDelegate) {
                [srDelegate closePopover];
            }
            [NSApp terminate:nil];
        });
    }
}
