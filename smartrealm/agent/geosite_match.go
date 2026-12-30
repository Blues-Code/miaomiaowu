package main

import (
	"encoding/binary"
	"errors"
	"log"
	"os"
	"regexp"
	"strings"
	"time"
)

// 读取内核自带的 GeoSite.dat，判断域名是否属于国内。
//
// 仅用于在界面上提示"固定出口名单里有哪些国内域名"，实际分流仍由内核按订阅规则决定。
// 文件是 v2ray 的 protobuf 格式，这里只需要其中一个分类的三个字段，手工解析约几十行，
// 比为此引入 protobuf 依赖更合适。

// geoSiteSet 是 GeoSite 中一个分类的全部匹配条件。
type geoSiteSet struct {
	full     map[string]bool
	suffix   map[string]bool
	keywords []string
	regexes  []*regexp.Regexp
}

func (s *geoSiteSet) match(host string) bool {
	h := sanitizeDomainEntry(host)
	if h == "" {
		return false
	}
	if s.full[h] {
		return true
	}
	// 逐级去掉最左边一段再查表：a.b.cn → b.cn → cn。分类有几万条，不能对每条都做后缀比较。
	for rest := h; ; {
		if s.suffix[rest] {
			return true
		}
		i := strings.IndexByte(rest, '.')
		if i < 0 {
			break
		}
		rest = rest[i+1:]
	}
	for _, k := range s.keywords {
		if strings.Contains(h, k) {
			return true
		}
	}
	for _, re := range s.regexes {
		if re.MatchString(h) {
			return true
		}
	}
	return false
}

var errGeoSiteFormat = errors.New("GeoSite 文件格式不正确")

// eachProtoField 依次取出一段 protobuf 消息的字段。varint 字段的值放在 num，长度前缀字段的内容放在 data。
// 文件来自磁盘，可能只写了一半，所以每个长度都要先核对剩余字节数。
func eachProtoField(b []byte, visit func(field int, num uint64, data []byte) error) error {
	for len(b) > 0 {
		key, n := binary.Uvarint(b)
		if n <= 0 {
			return errGeoSiteFormat
		}
		b = b[n:]
		var num uint64
		var data []byte
		switch key & 7 {
		case 0:
			if num, n = binary.Uvarint(b); n <= 0 {
				return errGeoSiteFormat
			}
			b = b[n:]
		case 2:
			size, n := binary.Uvarint(b)
			if n <= 0 || size > uint64(len(b)-n) {
				return errGeoSiteFormat
			}
			data = b[n : n+int(size)]
			b = b[n+int(size):]
		default:
			return errGeoSiteFormat
		}
		if err := visit(int(key>>3), num, data); err != nil {
			return err
		}
	}
	return nil
}

// add 收录一条域名条件。类型编号由 v2ray 的 Domain.Type 定义：0 关键字，1 正则，2 域名及子域名，3 完整匹配。
func (s *geoSiteSet) add(kind uint64, value string) {
	switch kind {
	case 0:
		s.keywords = append(s.keywords, value)
	case 1:
		// 个别正则可能用到 Go 不支持的语法，跳过它只会少提示一个域名，不影响分流。
		if re, err := regexp.Compile(value); err == nil {
			s.regexes = append(s.regexes, re)
		}
	case 2:
		s.suffix[value] = true
	case 3:
		s.full[value] = true
	}
}

// parseGeoSite 取出 raw 中名为 code 的分类，找不到时返回错误。
func parseGeoSite(raw []byte, code string) (*geoSiteSet, error) {
	var set *geoSiteSet
	err := eachProtoField(raw, func(field int, _ uint64, entry []byte) error {
		if field != 1 || set != nil {
			return nil
		}
		// 每个分类先写名称再写域名。名称不符就不解析后面的几万条。
		var found *geoSiteSet
		return eachProtoField(entry, func(f int, _ uint64, data []byte) error {
			if f == 1 && strings.EqualFold(string(data), code) {
				found = &geoSiteSet{full: map[string]bool{}, suffix: map[string]bool{}}
				set = found
				return nil
			}
			if f != 2 || found == nil {
				return nil
			}
			var kind uint64
			var value string
			if err := eachProtoField(data, func(df int, num uint64, dv []byte) error {
				switch df {
				case 1:
					kind = num
				case 2:
					value = strings.ToLower(string(dv))
				}
				return nil
			}); err != nil {
				return err
			}
			if value != "" {
				found.add(kind, value)
			}
			return nil
		})
	})
	if err != nil {
		return nil, err
	}
	if set == nil {
		return nil, errors.New("GeoSite 中没有分类 " + code)
	}
	return set, nil
}

// geoSiteCache 保存上次解析的结果。内核更新会替换文件，因此按修改时间和大小判断是否需要重读。
type geoSiteCache struct {
	modTime time.Time
	size    int64
	set     *geoSiteSet
}

// domesticGeoSite 返回国内域名分类；文件缺失或损坏时返回 nil，界面不显示提示，其他功能不受影响。
// 分类用 cn，与订阅规则 GEOSITE,cn,DIRECT 一致，保证"提示为国内"的域名移出名单后确实会直连。
func (m *CoreManager) domesticGeoSite() *geoSiteSet {
	path := m.geoSitePath()
	st, err := os.Stat(path)
	if err != nil {
		return nil
	}
	m.geoSiteMu.Lock()
	defer m.geoSiteMu.Unlock()
	if m.geoSite.size == st.Size() && m.geoSite.modTime.Equal(st.ModTime()) {
		return m.geoSite.set
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	set, err := parseGeoSite(raw, "cn")
	if err != nil {
		log.Printf("geosite: %v", err)
	}
	// 解析失败也记下来，否则每次打开页面都会重读同一个坏文件。
	m.geoSite = geoSiteCache{modTime: st.ModTime(), size: st.Size(), set: set}
	return set
}
