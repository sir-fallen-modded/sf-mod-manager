# expect: net.socket
extends Node
func _ready():
	var p = StreamPeerTCP.new()
	p.connect_to_host("example.invalid", 80)
