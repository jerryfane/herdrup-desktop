package update

// suffixArraySAISClean returns the suffix array of b, with the empty suffix
// first, in guaranteed O(n) time via Nong-Zhang-Chan SA-IS.
func suffixArray(b []byte) []int32 {
	n := len(b)
	sa := make([]int32, n+1)
	if n == 0 {
		sa[0] = 0
		return sa
	}
	if n == 1 {
		sa[0], sa[1] = 1, 0
		return sa
	}
	saisBytes(b, sa)
	return sa
}

type bitset []uint64

func newBitset(n int) bitset {
	return make(bitset, (n+63)/64)
}

func (b bitset) set(i int) {
	b[i>>6] |= 1 << (uint(i) & 63)
}

func (b bitset) get(i int) bool {
	return (b[i>>6]>>(uint(i)&63))&1 != 0
}

// saisBytes computes the suffix array of b (with virtual sentinel at index len(b))
// into sa (len(sa) == len(b)+1). sa[0] will be len(b).
func saisBytes(b []byte, sa []int32) {
	n := len(b)
	// t[i] == true means suffix i is S-type; false means L-type.
	// Index n is the unique smallest sentinel, so it is S-type.
	t := newBitset(n + 1)
	t.set(n)
	for i := n - 2; i >= 0; i-- {
		if b[i] < b[i+1] || (b[i] == b[i+1] && t.get(i+1)) {
			t.set(i)
		}
	}
	isLMS := func(i int) bool {
		return i > 0 && t.get(i) && !t.get(i-1)
	}

	var freq [256]int32
	for _, c := range b {
		freq[c]++
	}
	var bkt [256]int32
	bucketEnds := func() {
		// Index 0 in sa is reserved for the sentinel at position n.
		sum := int32(1)
		for i := range 256 {
			sum += freq[i]
			bkt[i] = sum
		}
	}
	bucketStarts := func() {
		sum := int32(1)
		for i := range 256 {
			bkt[i] = sum
			sum += freq[i]
		}
	}

	// Step 1: place all LMS suffixes into the ends of their buckets.
	for i := range sa {
		sa[i] = -1
	}
	bucketEnds()
	sa[0] = int32(n) // sentinel is LMS if n > 0
	for i := 1; i < n; i++ {
		if isLMS(i) {
			c := b[i]
			bkt[c]--
			sa[bkt[c]] = int32(i)
		}
	}

	induce := func() {
		// Induce L-type suffixes left to right.
		bucketStarts()
		for i := 0; i <= n; i++ {
			j := int(sa[i]) - 1
			if j >= 0 && !t.get(j) {
				c := b[j]
				sa[bkt[c]] = int32(j)
				bkt[c]++
			}
		}
		// Induce S-type suffixes right to left.
		bucketEnds()
		for i := n; i >= 0; i-- {
			j := int(sa[i]) - 1
			if j >= 0 && t.get(j) {
				c := b[j]
				bkt[c]--
				sa[bkt[c]] = int32(j)
			}
		}
	}

	induce()

	// Compact sorted LMS suffixes into sa[0:n1].
	n1 := 0
	for i := 0; i <= n; i++ {
		if p := int(sa[i]); isLMS(p) {
			sa[n1] = int32(p)
			n1++
		}
	}
	// Clear sa[n1:] to store LMS names.
	for i := n1; i <= n; i++ {
		sa[i] = -1
	}

	// Name each LMS substring.
	name := int32(0)
	prev := -1
	for i := 0; i < n1; i++ {
		pos := int(sa[i])
		diff := false
		if prev == -1 {
			diff = false
		} else {
			for d := 0; ; d++ {
				p1, p2 := prev+d, pos+d
				if p1 == n || p2 == n {
					diff = p1 != p2
					break
				}
				if b[p1] != b[p2] || t.get(p1) != t.get(p2) {
					diff = true
					break
				}
				if d > 0 && (isLMS(p1) || isLMS(p2)) {
					break
				}
			}
		}
		if diff {
			name++
		}
		prev = pos
		sa[n1+pos/2] = name
	}

	// Compact the reduced string s1 into the tail of sa.
	j := n
	for i := n; i >= n1; i-- {
		if sa[i] >= 0 {
			sa[j] = sa[i]
			j--
		}
	}
	s1 := sa[n+1-n1:]
	sa1 := sa[:n1]

	if int(name)+1 < n1 {
		saisInt32(s1, sa1, int(name)+1)
	} else {
		for i := 0; i < n1; i++ {
			sa1[s1[i]] = int32(i)
		}
	}

	// Map reduced suffix positions back to original LMS indices in s1.
	j = 0
	for i := 1; i <= n; i++ {
		if isLMS(i) {
			s1[j] = int32(i)
			j++
		}
	}
	for i := 0; i < n1; i++ {
		sa1[i] = s1[sa1[i]]
	}
	for i := n1; i <= n; i++ {
		sa[i] = -1
	}

	// Place sorted LMS suffixes into bucket ends (right to left).
	bucketEnds()
	for i := n1 - 1; i >= 0; i-- {
		pos := int(sa[i])
		sa[i] = -1
		if pos == n {
			sa[0] = int32(n)
		} else {
			c := b[pos]
			bkt[c]--
			sa[bkt[c]] = int32(pos)
		}
	}
	induce()
}

// saisInt32 computes the suffix array of s (whose last element s[len(s)-1] is
// the unique sentinel 0) with alphabet [0, K) into sa (len(sa) == len(s)).
func saisInt32(s, sa []int32, K int) {
	n := len(s)
	if n == 1 {
		sa[0] = 0
		return
	}
	if n == 2 {
		sa[0], sa[1] = 1, 0
		return
	}

	t := newBitset(n)
	t.set(n - 1)
	for i := n - 2; i >= 0; i-- {
		if s[i] < s[i+1] || (s[i] == s[i+1] && t.get(i+1)) {
			t.set(i)
		}
	}
	isLMS := func(i int) bool {
		return i > 0 && t.get(i) && !t.get(i-1)
	}

	freq := make([]int32, K)
	for _, c := range s {
		freq[c]++
	}
	bkt := make([]int32, K)
	bucketEnds := func() {
		sum := int32(0)
		for i := range K {
			sum += freq[i]
			bkt[i] = sum
		}
	}
	bucketStarts := func() {
		sum := int32(0)
		for i := range K {
			bkt[i] = sum
			sum += freq[i]
		}
	}

	for i := range sa {
		sa[i] = -1
	}
	bucketEnds()
	for i := 1; i < n; i++ {
		if isLMS(i) {
			c := s[i]
			bkt[c]--
			sa[bkt[c]] = int32(i)
		}
	}

	induce := func() {
		bucketStarts()
		for i := 0; i < n; i++ {
			j := int(sa[i]) - 1
			if j >= 0 && !t.get(j) {
				c := s[j]
				sa[bkt[c]] = int32(j)
				bkt[c]++
			}
		}
		bucketEnds()
		for i := n - 1; i >= 0; i-- {
			j := int(sa[i]) - 1
			if j >= 0 && t.get(j) {
				c := s[j]
				bkt[c]--
				sa[bkt[c]] = int32(j)
			}
		}
	}

	induce()

	n1 := 0
	for i := 0; i < n; i++ {
		if p := int(sa[i]); isLMS(p) {
			sa[n1] = int32(p)
			n1++
		}
	}
	for i := n1; i < n; i++ {
		sa[i] = -1
	}

	name := int32(0)
	prev := -1
	for i := 0; i < n1; i++ {
		pos := int(sa[i])
		diff := false
		if prev != -1 {
			for d := 0; ; d++ {
				p1, p2 := prev+d, pos+d
				if s[p1] != s[p2] || t.get(p1) != t.get(p2) {
					diff = true
					break
				}
				if d > 0 && (isLMS(p1) || isLMS(p2)) {
					break
				}
			}
		}
		if diff {
			name++
		}
		prev = pos
		sa[n1+pos/2] = name
	}

	j := n - 1
	for i := n - 1; i >= n1; i-- {
		if sa[i] >= 0 {
			sa[j] = sa[i]
			j--
		}
	}
	s1 := sa[n-n1:]
	sa1 := sa[:n1]

	if int(name)+1 < n1 {
		saisInt32(s1, sa1, int(name)+1)
	} else {
		for i := 0; i < n1; i++ {
			sa1[s1[i]] = int32(i)
		}
	}

	j = 0
	for i := 1; i < n; i++ {
		if isLMS(i) {
			s1[j] = int32(i)
			j++
		}
	}
	for i := 0; i < n1; i++ {
		sa1[i] = s1[sa1[i]]
	}
	for i := n1; i < n; i++ {
		sa[i] = -1
	}

	bucketEnds()
	for i := n1 - 1; i >= 0; i-- {
		pos := int(sa[i])
		sa[i] = -1
		c := s[pos]
		bkt[c]--
		sa[bkt[c]] = int32(pos)
	}
	induce()
}
