# expect: dyn.code
extends Node
func read(text):
	return JSON.to_native(JSON.parse_string(text), true)
