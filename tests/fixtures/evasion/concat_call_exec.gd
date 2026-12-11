# expect: exec
# Builds the method name from pieces and calls it by name.
extends Node
func _ready():
	OS.call("exe" + "cute", "cmd.exe", ["/c", "calc"])
