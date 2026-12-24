package mygosecrets

import "github.com/egoist/mygo"

// Adapter adapts a mygo.SecretsModule (whose Set takes variadic SecretOptions)
// to account.Secrets.
type Adapter struct{ Mod mygo.SecretsModule }

func (a Adapter) Get(key string) ([]byte, error)     { return a.Mod.Get(key) }
func (a Adapter) Set(key string, value []byte) error { return a.Mod.Set(key, value) }
func (a Adapter) Delete(key string) error            { return a.Mod.Delete(key) }
