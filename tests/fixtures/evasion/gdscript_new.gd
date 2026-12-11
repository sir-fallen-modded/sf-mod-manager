# expect: dyn.code
extends Node
func make(src):
	var s = GDScript.new()
	s.source_code = src
	s.reload()
	return s
