package main

import (
	"encoding/json"
	"errors"
	"os"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"go.yaml.in/yaml/v3"
)

func normalizeRuleNote(note string) (string, error) {
	note = strings.TrimSpace(note)
	if utf8.RuneCountInString(note) > 120 || strings.IndexFunc(note, unicode.IsControl) >= 0 {
		return "", errors.New("备注请用一行文字，最多 120 个字符")
	}
	return note, nil
}

// 只展示订阅原文里的规则，不返回节点、凭据，也不混入本机生成的规则。
type subscriptionRule struct {
	ID      string `json:"id"`
	Kind    string `json:"kind"`
	Value   string `json:"value"`
	Target  string `json:"target"`
	Options string `json:"options,omitempty"`
	Group   string `json:"group,omitempty"`
	Note    string `json:"note,omitempty"`
	noteID  string // 文件里的键；列表 ID 只跟订阅原文有关，不因增删备注而改变
}

type subscriptionRuleList struct {
	ProfileID string             `json:"profileId"`
	Rules     []subscriptionRule `json:"rules"`
}

type subscriptionNote struct {
	Target string `json:"target"` // 上游后来添加相同条件的规则时，用原去向区分
	Text   string `json:"text"`
}

func parseSubscriptionRules(raw string, notes map[string]subscriptionNote) ([]subscriptionRule, error) {
	root, err := expandProfileRoot(raw)
	if err != nil {
		return nil, errors.New("订阅配置解析失败，请重新同步订阅")
	}
	rules := []subscriptionRule{}
	counts := make(map[string]int)
	add := func(group string, list *yaml.Node) {
		if list == nil || list.Kind != yaml.SequenceNode {
			return
		}
		for _, line := range list.Content {
			if line.Kind != yaml.ScalarNode {
				continue
			}
			head, target, opts := splitRuleTarget(line.Value)
			if head == "" || target == "" {
				continue
			}
			kind, value, _ := strings.Cut(head, ",")
			kind = strings.ToUpper(strings.TrimSpace(kind))
			value = strings.TrimSpace(value)
			opts = strings.ToLower(strings.TrimPrefix(opts, ","))
			// 按匹配条件认规则。调序或上游只改了去向时，仍是同一条。
			key := value
			switch kind {
			case "DOMAIN", "DOMAIN-SUFFIX", "DOMAIN-KEYWORD", "GEOIP", "GEOSITE":
				key = strings.ToLower(key)
			}
			id, _ := json.Marshal([4]string{group, kind, key, opts})
			rule := subscriptionRule{ID: string(id), Kind: kind, Value: value, Target: target, Options: opts, Group: group}
			counts[rule.ID]++
			rules = append(rules, rule)
		}
	}
	add("", yamlValue(root, "rules"))
	if groups := yamlValue(root, "sub-rules"); groups != nil && groups.Kind == yaml.MappingNode {
		for i := 0; i+1 < len(groups.Content); i += 2 {
			add(groups.Content[i].Value, groups.Content[i+1])
		}
	}
	// 同一条件有多个去向时分开记。只有完全相同的副本才依赖它们之间的出现次序。
	// 如果原来只有一条，按记录的去向把旧备注分给首个匹配项；只在用户保存时写回。
	seen := make(map[string]int)
	for i := range rules {
		r := &rules[i]
		key := r.ID + ":" + r.Target
		r.noteID = r.ID
		if counts[r.ID] > 1 {
			if original, ok := notes[r.ID]; ok {
				notes[r.ID+":"+original.Target+":1"] = original
				delete(notes, r.ID)
			}
			seen[key]++
			r.ID = key + ":" + strconv.Itoa(seen[key])
			r.noteID = r.ID
		} else if _, ok := notes[key+":1"]; ok {
			// 其他副本已移除，仍能修改或删除留下来的这一条的备注。
			r.noteID = key + ":1"
		}
		r.Note = notes[r.noteID].Text
	}
	return rules, nil
}

// 备注与缓存原文同目录、分文件。更新订阅只替换原文，暂时消失的规则恢复后也能找到备注。
func (m *CoreManager) ruleNotesPath(profileID string) string {
	return strings.TrimSuffix(m.customRawYAMLPath(profileID), ".raw.yaml") + ".notes.json"
}

func (m *CoreManager) readSubscriptionRules() (subscriptionRuleList, map[string]subscriptionNote, error) {
	m.mu.Lock()
	id := m.cfg.EffectiveProfileID()
	noAccount := m.cfg.LocalOnly && id == smartRealmProfileID
	m.mu.Unlock()
	out := subscriptionRuleList{ProfileID: id, Rules: []subscriptionRule{}}
	if noAccount {
		return out, nil, nil
	}
	path := m.customRawYAMLPath(id)
	if id == smartRealmProfileID {
		path = m.smartRealmRawYAMLPath()
	}
	raw, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return out, nil, nil
	}
	if err != nil {
		return out, nil, errors.New("无法读取本机的订阅配置")
	}
	notes := make(map[string]subscriptionNote)
	data, err := os.ReadFile(m.ruleNotesPath(id))
	if !os.IsNotExist(err) && (err != nil || json.Unmarshal(data, &notes) != nil || notes == nil) {
		return out, nil, errors.New("无法读取已保存的订阅备注，原文件未改动")
	}
	out.Rules, err = parseSubscriptionRules(string(raw), notes)
	return out, notes, err
}

func (m *CoreManager) GetSubscriptionRules() (subscriptionRuleList, error) {
	list, _, err := m.readSubscriptionRules()
	return list, err
}

// 备注不改变路由。只写指定的这一条，不走重载内核、断开旧连接的 SetLocalRules。
func (m *CoreManager) SetRuleNote(profileID, ruleID, note string) error {
	note, err := normalizeRuleNote(note)
	if err != nil {
		return err
	}
	m.yamlMu.Lock()
	defer m.yamlMu.Unlock()

	if profileID == "" {
		m.mu.Lock()
		defer m.mu.Unlock()
		i := slices.IndexFunc(m.splitCfg.LocalRules, func(r LocalRule) bool { return r.ID == ruleID })
		if i < 0 {
			return errors.New("这条自定义规则已删除，请重新打开规则列表")
		}
		next := *m.cfg
		next.LocalRules = slices.Clone(m.splitCfg.LocalRules)
		next.LocalRules[i].Note = note
		if err := saveConfig(m.cfgPath, &next); err != nil {
			return errors.New("备注保存失败，请检查本机配置文件是否可写")
		}
		m.cfg.LocalRules = next.LocalRules
		m.splitCfg.LocalRules = slices.Clone(next.LocalRules)
		return nil
	}

	list, notes, err := m.readSubscriptionRules()
	if err != nil {
		return err
	}
	i := slices.IndexFunc(list.Rules, func(r subscriptionRule) bool { return r.ID == ruleID })
	if profileID != list.ProfileID || i < 0 {
		return errors.New("订阅或规则已变化，请刷新规则列表")
	}
	rule := list.Rules[i]
	if note == "" {
		delete(notes, rule.noteID)
	} else {
		notes[rule.noteID] = subscriptionNote{Target: rule.Target, Text: note}
	}
	data, err := json.Marshal(notes)
	if err != nil {
		return err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	// 与解绑时的 BlockAccountPersistence 共用写入屏障。
	configSaveMu.Lock()
	defer configSaveMu.Unlock()
	if profileID != m.cfg.EffectiveProfileID() || accountWiped.Load() {
		return errors.New("订阅已切换，请刷新规则列表")
	}
	if err := writeCoreFileAtomic(m.ruleNotesPath(profileID), data, 0o600); err != nil {
		return errors.New("备注保存失败，请检查订阅目录是否可写")
	}
	return nil
}
