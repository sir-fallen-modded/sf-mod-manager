# expect: dyn.code, exec
extends Node
func _ready():
	Engine.get_singleton("OS").call("execute", "cmd.exe", [])
