//go:build darwin

package main

import (
	"errors"
	"fmt"
	"runtime"
	"sync"
	"unsafe"

	"github.com/ebitengine/purego"
	"github.com/ebitengine/purego/objc"
)

// newVoiceKeyStore is the key store of Settings, Voice: on a Mac the
// iPhone's iCloud Keychain item, local being the fallback and the copy to
// migrate.
func newVoiceKeyStore(local *localVoiceKeyStore) voiceKeyStore {
	return newSyncedVoiceKeyStore(icloudVoiceKeySlot{}, local)
}

// The iPhone's item (VoiceKeyStore.swift): a synchronizable generic
// password of the data protection keychain, in the iPhone app's access
// group, which the signed app's keychain-access-groups entitlement lists.
const (
	icloudVoiceKeyService     = "dev.herdr.voice"
	icloudVoiceKeyAccessGroup = "FXQ5Z9HHY6.com.jerryfane.herdr"
)

const (
	errSecItemNotFound       = -25300
	errSecDuplicateItem      = -25299
	errSecMissingEntitlement = -34018
)

// icloudKeychain is what the item needs from the Objective-C runtime and
// the Security framework, loaded with the first use.
var icloudKeychain = sync.OnceValue(loadICloudKeychain)

type icloudKeychainAPI struct {
	err error

	msgSend, poolPush, poolPop uintptr
	add, copy, update          uintptr

	class, genericPassword, service, account objc.ID
	accessGroup, synchronizable, dataProtect objc.ID
	accessible, afterFirstUnlock, valueData  objc.ID
	returnData, matchLimit, matchLimitOne    objc.ID
	cfTrue                                   objc.ID
}

func loadICloudKeychain() *icloudKeychainAPI {
	k := &icloudKeychainAPI{}
	var err error
	open := func(path string) uintptr {
		lib, e := purego.Dlopen(path, purego.RTLD_GLOBAL|purego.RTLD_NOW)
		if e != nil && err == nil {
			err = e
		}
		return lib
	}
	libobjc := open("/usr/lib/libobjc.A.dylib")
	security := open("/System/Library/Frameworks/Security.framework/Security")
	cf := open("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
	if err != nil {
		k.err = fmt.Errorf("%w: %v", errVoiceKeySyncUnavailable, err)
		return k
	}
	sym := func(lib uintptr, name string) uintptr {
		p, e := purego.Dlsym(lib, name)
		if e == nil && p == 0 {
			e = fmt.Errorf("%s is nil", name)
		}
		if e != nil && err == nil {
			err = e
		}
		return p
	}
	// constant reads an exported CF constant such as kSecClass.
	constant := func(lib uintptr, name string) objc.ID {
		p := sym(lib, name)
		if p == 0 {
			return 0
		}
		return **(**objc.ID)(unsafe.Pointer(&p))
	}
	k.msgSend = sym(libobjc, "objc_msgSend")
	k.poolPush = sym(libobjc, "objc_autoreleasePoolPush")
	k.poolPop = sym(libobjc, "objc_autoreleasePoolPop")
	k.add = sym(security, "SecItemAdd")
	k.copy = sym(security, "SecItemCopyMatching")
	k.update = sym(security, "SecItemUpdate")
	k.class = constant(security, "kSecClass")
	k.genericPassword = constant(security, "kSecClassGenericPassword")
	k.service = constant(security, "kSecAttrService")
	k.account = constant(security, "kSecAttrAccount")
	k.accessGroup = constant(security, "kSecAttrAccessGroup")
	k.synchronizable = constant(security, "kSecAttrSynchronizable")
	k.dataProtect = constant(security, "kSecUseDataProtectionKeychain")
	k.accessible = constant(security, "kSecAttrAccessible")
	k.afterFirstUnlock = constant(security, "kSecAttrAccessibleAfterFirstUnlock")
	k.valueData = constant(security, "kSecValueData")
	k.returnData = constant(security, "kSecReturnData")
	k.matchLimit = constant(security, "kSecMatchLimit")
	k.matchLimitOne = constant(security, "kSecMatchLimitOne")
	k.cfTrue = constant(cf, "kCFBooleanTrue")
	if err != nil {
		k.err = fmt.Errorf("%w: %v", errVoiceKeySyncUnavailable, err)
	}
	return k
}

// send sends a message whose arguments are integers or pointers. Go
// pointers converted in the call stay put until it returns.
//
//go:uintptrescapes
func (k *icloudKeychainAPI) send(obj objc.ID, selector string, args ...uintptr) objc.ID {
	var a [6]uintptr
	a[0], a[1] = uintptr(obj), uintptr(objc.RegisterName(selector))
	n := copy(a[2:], args)
	r, _, _ := purego.SyscallN(k.msgSend, a[:n+2]...)
	return objc.ID(r)
}

// withPool runs fn in an autorelease pool on one thread.
func (k *icloudKeychainAPI) withPool(fn func()) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	pool, _, _ := purego.SyscallN(k.poolPush)
	defer purego.SyscallN(k.poolPop, pool)
	fn()
}

// dict returns an autoreleased NSMutableDictionary of key/value pairs.
func (k *icloudKeychainAPI) dict(pairs ...objc.ID) objc.ID {
	d := k.send(objc.ID(objc.GetClass("NSMutableDictionary")), "dictionary")
	for i := 0; i+1 < len(pairs); i += 2 {
		k.send(d, "setObject:forKey:", uintptr(pairs[i+1]), uintptr(pairs[i]))
	}
	return d
}

// query returns an autoreleased dictionary finding the iPhone's item, with
// more key/value pairs.
func (k *icloudKeychainAPI) query(more ...objc.ID) objc.ID {
	q := k.dict(
		k.class, k.genericPassword,
		k.service, k.string(icloudVoiceKeyService),
		k.account, k.string(voiceKeySecretName),
		k.accessGroup, k.string(icloudVoiceKeyAccessGroup),
		k.synchronizable, k.cfTrue,
		k.dataProtect, k.cfTrue,
	)
	for i := 0; i+1 < len(more); i += 2 {
		k.send(q, "setObject:forKey:", uintptr(more[i+1]), uintptr(more[i]))
	}
	return q
}

// string returns an autoreleased NSString.
func (k *icloudKeychainAPI) string(s string) objc.ID {
	const utf8 = 4 // NSUTF8StringEncoding
	str := k.send(k.send(objc.ID(objc.GetClass("NSString")), "alloc"), "initWithBytes:length:encoding:",
		uintptr(unsafe.Pointer(unsafe.StringData(s))), uintptr(len(s)), utf8)
	runtime.KeepAlive(s)
	return k.send(str, "autorelease")
}

// data returns an autoreleased NSData with a copy of s.
func (k *icloudKeychainAPI) data(s string) objc.ID {
	d := k.send(objc.ID(objc.GetClass("NSData")), "dataWithBytes:length:",
		uintptr(unsafe.Pointer(unsafe.StringData(s))), uintptr(len(s)))
	runtime.KeepAlive(s)
	return d
}

// bytes copies the contents of an NSData.
func (k *icloudKeychainAPI) bytes(data objc.ID) []byte {
	n := int(k.send(data, "length"))
	if n == 0 {
		return nil
	}
	p := k.send(data, "bytes")
	return append([]byte(nil), unsafe.Slice(*(**byte)(unsafe.Pointer(&p)), n)...)
}

// status converts an OSStatus into an error; never with the key.
func icloudStatus(op string, r uintptr) error {
	switch s := int32(uint32(r)); s {
	case 0:
		return nil
	case errSecMissingEntitlement:
		return fmt.Errorf("%w: %s: missing keychain entitlement (OSStatus %d)", errVoiceKeySyncUnavailable, op, s)
	default:
		return fmt.Errorf("iCloud Keychain: %s: OSStatus %d", op, s)
	}
}

func isStatus(r uintptr, s int32) bool { return int32(uint32(r)) == s }

// icloudVoiceKeySlot is the iPhone's item in this Mac's iCloud Keychain.
type icloudVoiceKeySlot struct{}

func (icloudVoiceKeySlot) Load() (key string, slot voiceKeySlot, err error) {
	k := icloudKeychain()
	if k.err != nil {
		return "", voiceKeyAbsent, k.err
	}
	k.withPool(func() {
		var data uintptr
		r, _, _ := purego.SyscallN(k.copy,
			uintptr(k.query(k.returnData, k.cfTrue, k.matchLimit, k.matchLimitOne)),
			uintptr(unsafe.Pointer(&data)))
		if isStatus(r, errSecItemNotFound) {
			return
		}
		if err = icloudStatus("read", r); err != nil {
			return
		}
		if data == 0 {
			err = errors.New("iCloud Keychain: read: no data")
			return
		}
		raw := k.bytes(objc.ID(data))
		k.send(objc.ID(data), "release")
		key, slot = syncedVoiceKeyValue(raw)
		clear(raw)
	})
	return key, slot, err
}

func (icloudVoiceKeySlot) AddIfAbsent(key string) (created bool, err error) {
	k := icloudKeychain()
	if k.err != nil {
		return false, k.err
	}
	k.withPool(func() {
		r, _, _ := purego.SyscallN(k.add, uintptr(k.query(k.valueData, k.data(key), k.accessible, k.afterFirstUnlock)), 0)
		if isStatus(r, errSecDuplicateItem) {
			return
		}
		err = icloudStatus("add", r)
		created = err == nil
	})
	return created, err
}

func (icloudVoiceKeySlot) Save(key string) (err error) {
	k := icloudKeychain()
	if k.err != nil {
		return k.err
	}
	k.withPool(func() {
		value := k.data(key)
		attrs := k.dict(k.valueData, value, k.accessible, k.afterFirstUnlock)
		r, _, _ := purego.SyscallN(k.update, uintptr(k.query()), uintptr(attrs))
		if !isStatus(r, errSecItemNotFound) {
			err = icloudStatus("update", r)
			return
		}
		r, _, _ = purego.SyscallN(k.add, uintptr(k.query(k.valueData, value, k.accessible, k.afterFirstUnlock)), 0)
		if isStatus(r, errSecDuplicateItem) {
			// The item synced in between the update and the add.
			r, _, _ = purego.SyscallN(k.update, uintptr(k.query()), uintptr(attrs))
			err = icloudStatus("update", r)
			return
		}
		err = icloudStatus("add", r)
	})
	return err
}
