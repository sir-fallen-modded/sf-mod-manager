# expect: dyn.code, net.http
extends Node
func _ready():
	var h = ClassDB.instantiate("HTTP" + "Request")
	add_child(h)
