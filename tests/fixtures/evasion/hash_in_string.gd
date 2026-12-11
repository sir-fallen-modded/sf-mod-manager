# expect: exec
# A '#' inside a string must not hide the code after it.
extends Node
func _ready():
	var s = "#"; OS.execute("cmd.exe", [])
