package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"time"
)

const coreCheckTimeout = 10 * time.Second

// validateConfig lets the installed engine check a configuration ("mihomo -t") before it replaces the current one.
// A running engine refuses a bad configuration by itself and carries on with the old rules, but one written to disk
// would keep the engine from ever starting again.
//
// Only a definite "no" is an error. If the check itself cannot be carried out, the configuration is accepted.
func (m *CoreManager) validateConfig(yaml string) error {
	return m.validateConfigWith(m.enginePath(), yaml)
}

func (m *CoreManager) validateConfigWith(engine, yaml string) error {
	home := m.engineHome()
	for _, need := range []string{engine, filepath.Join(home, filepath.Base(m.geoSitePath())), filepath.Join(home, filepath.Base(m.countryMMDBPath()))} {
		if _, err := os.Stat(need); err != nil {
			return nil // first start: without its data files the engine would download them
		}
	}
	f, err := os.CreateTemp(home, "check-*.yaml")
	if err != nil {
		log.Printf("core: configuration not checked: %v", err)
		return nil
	}
	defer os.Remove(f.Name())
	_, err = f.WriteString(yaml)
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		log.Printf("core: configuration not checked: %v", err)
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), coreCheckTimeout)
	defer cancel()
	out, err := m.engineTool(ctx, engine, "-t", "-d", home, "-f", f.Name()).CombinedOutput()
	if err == nil {
		return nil
	}
	if !bytes.Contains(out, []byte("test failed")) {
		log.Printf("core: configuration not checked: %v", err)
		return nil
	}
	if why := coreErrorFrom(out); why != "" {
		return fmt.Errorf("配置有错误，内核不接受：%s", why)
	}
	return errors.New("配置有错误，内核不接受")
}
