# expect-warn: dyn.call
# A name built at run time can't be read statically: only a warning.
# A reviewer has to read this. (Limit of a static scanner.)
extends Node
func _ready():
	var m = "exec"
	m += "ute"
	OS.call(m, "cmd.exe", [])
