//go:build darwin

package main

import (
	"fmt"
	"net"
	"net/netip"
	"time"
	"unsafe"

	"golang.org/x/net/route"
	"golang.org/x/sys/unix"
)

const (
	utunControlName  = "com.apple.net.utun_control"
	sysprotoControl  = 2 // SYSPROTO_CONTROL
	utunOptIfname    = 2 // UTUN_OPT_IFNAME
	siocAIFAddrIn6   = 0x8080691a
	in6IffNoDAD      = 0x0020
	in6IffSecured    = 0x0400
	nd6InfiniteLife  = 0xffffffff
	routeWaitForPrev = 3 * time.Second
)

// ifaliasreq from net/if.h
type ifAliasReq struct {
	name                [unix.IFNAMSIZ]byte
	addr, dstaddr, mask unix.RawSockaddrInet4
}

// in6_aliasreq from netinet6/in6_var.h
type ifAliasReq6 struct {
	name                 [unix.IFNAMSIZ]byte
	addr, dstaddr, mask  unix.RawSockaddrInet6
	flags                uint32
	expire, preferred    int64
	validLife, prefrLife uint32
}

// openTUN creates the interface and its routes. Closing the descriptor (also by exiting) removes both.
func openTUN(routes []netip.Prefix) (int, error) {
	fd, err := unix.Socket(unix.AF_SYSTEM, unix.SOCK_DGRAM, sysprotoControl)
	if err != nil {
		return -1, fmt.Errorf("utun socket: %w", err)
	}
	unix.CloseOnExec(fd)
	info := &unix.CtlInfo{}
	copy(info.Name[:], utunControlName)
	if err := unix.IoctlCtlInfo(fd, info); err != nil {
		return -1, fmt.Errorf("utun control: %w", err)
	}
	if err := unix.Connect(fd, &unix.SockaddrCtl{ID: info.Id}); err != nil { // unit 0: next free utun
		return -1, fmt.Errorf("create utun: %w", err)
	}
	name, err := unix.GetsockoptString(fd, sysprotoControl, utunOptIfname)
	if err != nil {
		return -1, fmt.Errorf("utun name: %w", err)
	}
	if err := configure(name); err != nil {
		return -1, fmt.Errorf("configure %s: %w", name, err)
	}
	for _, r := range routes {
		if err := retryBusy(routeWaitForPrev, func() error { return addRoute(r) }); err != nil {
			return -1, fmt.Errorf("route %s: %w", r, err)
		}
	}
	return fd, nil
}

func configure(name string) error {
	s4, err := unix.Socket(unix.AF_INET, unix.SOCK_DGRAM, 0)
	if err != nil {
		return err
	}
	defer unix.Close(s4)
	mtu := unix.IfreqMTU{MTU: tunMTU}
	copy(mtu.Name[:], name)
	if err := unix.IoctlSetIfreqMTU(s4, &mtu); err != nil {
		return fmt.Errorf("mtu: %w", err)
	}
	a4 := sockaddr4(tunAddr4.Addr())
	req4 := ifAliasReq{addr: a4, dstaddr: a4, mask: sockaddr4(maskOf(tunAddr4))}
	copy(req4.name[:], name)
	if err := ioctl(s4, unix.SIOCAIFADDR, unsafe.Pointer(&req4)); err != nil {
		return fmt.Errorf("address: %w", err)
	}

	s6, err := unix.Socket(unix.AF_INET6, unix.SOCK_DGRAM, 0)
	if err != nil {
		return err
	}
	defer unix.Close(s6)
	req6 := ifAliasReq6{
		addr: sockaddr6(tunAddr6.Addr()), mask: sockaddr6(maskOf(tunAddr6)),
		flags: in6IffNoDAD | in6IffSecured, validLife: nd6InfiniteLife, prefrLife: nd6InfiniteLife,
	}
	copy(req6.name[:], name)
	if err := ioctl(s6, siocAIFAddrIn6, unsafe.Pointer(&req6)); err != nil {
		return fmt.Errorf("IPv6 address: %w", err)
	}
	return nil
}

func ioctl(fd int, req uint, arg unsafe.Pointer) error {
	if _, _, errno := unix.Syscall(unix.SYS_IOCTL, uintptr(fd), uintptr(req), uintptr(arg)); errno != 0 {
		return errno
	}
	return nil
}

func sockaddr4(a netip.Addr) unix.RawSockaddrInet4 {
	return unix.RawSockaddrInet4{Len: unix.SizeofSockaddrInet4, Family: unix.AF_INET, Addr: a.As4()}
}

func sockaddr6(a netip.Addr) unix.RawSockaddrInet6 {
	return unix.RawSockaddrInet6{Len: unix.SizeofSockaddrInet6, Family: unix.AF_INET6, Addr: a.As16()}
}

func maskOf(p netip.Prefix) netip.Addr {
	a, _ := netip.AddrFromSlice(net.CIDRMask(p.Bits(), p.Addr().BitLen()))
	return a
}

// routeRequest is the routing socket message that sends dst to our own interface address.
func routeRequest(dst netip.Prefix) ([]byte, error) {
	msg := route.RouteMessage{
		Version: unix.RTM_VERSION,
		Type:    unix.RTM_ADD,
		Flags:   unix.RTF_UP | unix.RTF_STATIC | unix.RTF_GATEWAY,
		Seq:     1,
	}
	if dst.Addr().Is4() {
		msg.Addrs = []route.Addr{
			unix.RTAX_DST:     &route.Inet4Addr{IP: dst.Addr().As4()},
			unix.RTAX_GATEWAY: &route.Inet4Addr{IP: tunAddr4.Addr().As4()},
			unix.RTAX_NETMASK: &route.Inet4Addr{IP: maskOf(dst).As4()},
		}
	} else {
		msg.Addrs = []route.Addr{
			unix.RTAX_DST:     &route.Inet6Addr{IP: dst.Addr().As16()},
			unix.RTAX_GATEWAY: &route.Inet6Addr{IP: tunAddr6.Addr().As16()},
			unix.RTAX_NETMASK: &route.Inet6Addr{IP: maskOf(dst).As16()},
		}
	}
	return msg.Marshal()
}

func addRoute(dst netip.Prefix) error {
	req, err := routeRequest(dst)
	if err != nil {
		return err
	}
	s, err := unix.Socket(unix.AF_ROUTE, unix.SOCK_RAW, 0)
	if err != nil {
		return err
	}
	defer unix.Close(s)
	_, err = unix.Write(s, req)
	return err
}
