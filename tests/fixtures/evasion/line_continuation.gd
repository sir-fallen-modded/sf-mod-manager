# expect: exec
extends Node
func _ready():
	OS\
	.execute("cmd.exe", [])
