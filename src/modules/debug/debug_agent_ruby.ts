/**
 * Generates the self-contained Ruby 3.x debug agent script for MKXP-Z,
 * written to `.rgss-script-editor/debug/agent.rb` when starting a debug session.
 *
 * Features:
 * - Loopback TCP transport (`127.0.0.1`, length-prefixed Marshal 4.8 frames).
 * - C-level `TracePoint` (`:line` + optional `:raise` for Break on Exception).
 * - Line & conditional breakpoints, `Continue`, `Step Over`, `Step Into`,
 *   `Step Out`, `Pause`, and `stopOnEntry`.
 * - Hierarchical expandable variable inspection (`Locals`, `Self / Instance`,
 *   curated `Globals`, `Array`, `Hash`, `Struct`, `Object`, and RGSS native
 *   types `Color`, `Tone`, `Rect`, `Table`) with pagination and expandable
 *   Watch / Debug Console `evaluate` results.
 */
export function generateRubyDebugAgent(): string {
  return `#==============================================================================
# ** RGSS Script Editor Debug Agent (MKXP-Z / Ruby 3.x)
#------------------------------------------------------------------------------
# Auto-generated before each debug session. Do not edit manually.
#==============================================================================

module RGSSDebugAgent
  SCOPE_LOCALS = 1
  SCOPE_SELF = 2
  SCOPE_GLOBALS = 3
  DYNAMIC_REF_START = 10

  POLL_LINE_MASK = 255
  POLL_INTERVAL_SEC = 0.12
  HANDSHAKE_TIMEOUT_SEC = 10.0
  MAX_STRING_PREVIEW = 200
  MAX_OBJECT_PREVIEW = 120
  MAX_INLINE_ARRAY = 8
  DEFAULT_PAGE_COUNT = 100
  MAX_STACK_FRAMES = 40

  IGNORED_GLOBALS = {
    '$!' => true, '$@' => true, '$_' => true, '$~' => true, '$&' => true,
    '$\`' => true, "$'" => true, '$+' => true, '$1' => true, '$2' => true,
    '$3' => true, '$4' => true, '$5' => true, '$6' => true, '$7' => true,
    '$8' => true, '$9' => true, '$=' => true, '$*' => true, '$$' => true,
    '$?' => true, '$:' => true, '$"' => true, '$/' => true, '$\\\\' => true,
    '$,' => true, '$;' => true, '$.' => true, '$<' => true, '$>' => true,
    '$0' => true, '$-0' => true, '$-a' => true, '$-d' => true, '$-F' => true,
    '$-i' => true, '$-I' => true, '$-l' => true, '$-p' => true, '$-v' => true,
    '$-w' => true, '$-W' => true, '$LOAD_PATH' => true, '$LOADED_FEATURES' => true,
    '$PROGRAM_NAME' => true, '$FILENAME' => true, '$VERBOSE' => true,
    '$SAFE' => true, '$KCODE' => true, '$stdin' => true, '$stdout' => true,
    '$stderr' => true, '$defout' => true, '$deferr' => true,
    '$CHILD_STATUS' => true, '$ERROR_INFO' => true, '$ERROR_POSITION' => true,
    '$FS' => true, '$FIELD_SEPARATOR' => true, '$OFS' => true,
    '$OUTPUT_FIELD_SEPARATOR' => true, '$RS' => true, '$INPUT_RECORD_SEPARATOR' => true,
    '$ORS' => true, '$OUTPUT_RECORD_SEPARATOR' => true, '$NR' => true,
    '$INPUT_LINE_NUMBER' => true, '$LAST_READ_LINE' => true,
    '$DEFAULT_OUTPUT' => true, '$DEFAULT_INPUT' => true, '$PID' => true,
    '$PROCESS_ID' => true, '$MATCH' => true, '$PREMATCH' => true,
    '$POSTMATCH' => true, '$LAST_PAREN_MATCH' => true, '$LAST_MATCH_INFO' => true,
    '$IGNORECASE' => true, '$ARGV' => true, '$binding' => true
  }.freeze

  #----------------------------------------------------------------------------
  # * Loopback TCP Transport (length-prefixed Marshal 4.8 frames)
  #----------------------------------------------------------------------------
  class TcpTransport
    def initialize(port)
      require 'socket'
      @sock = TCPSocket.new('127.0.0.1', port)
      @sock.sync = true
    end

    def send_msg(hash)
      return unless @sock
      payload = Marshal.dump(hash)
      header = [payload.bytesize].pack('N')
      @sock.write(header + payload)
    rescue StandardError
      close
    end

    def poll_msg
      return nil unless @sock
      ready = IO.select([@sock], nil, nil, 0)
      return nil unless ready
      read_msg
    rescue StandardError
      nil
    end

    def read_msg_blocking(timeout_sec = nil)
      return nil unless @sock
      if timeout_sec
        ready = IO.select([@sock], nil, nil, timeout_sec)
        return nil unless ready
      end
      read_msg
    rescue StandardError
      nil
    end

    def closed?
      @sock.nil? || @sock.closed?
    end

    def close
      @sock.close if @sock && !@sock.closed?
    rescue StandardError
      nil
    ensure
      @sock = nil
    end

    private

    def read_exact(n)
      buf = String.new(encoding: Encoding::BINARY)
      while buf.bytesize < n
        chunk = @sock.read(n - buf.bytesize)
        return nil if chunk.nil? || chunk.empty?
        buf << chunk
      end
      buf
    end

    def read_msg
      hdr = read_exact(4)
      return nil unless hdr
      len = hdr.unpack1('N')
      return nil if len.nil? || len <= 0
      payload = read_exact(len)
      return nil unless payload
      Marshal.load(payload)
    end
  end

  #----------------------------------------------------------------------------
  # * Agent Lifecycle
  #----------------------------------------------------------------------------
  def self.start
    return if @started
    @started = true
    @in_agent = true
    @connected = false

    @root_dir = normalize_slashes(File.expand_path('.'))
    @root_prefix = @root_dir.downcase + '/'
    @agent_key = normalize_key(File.expand_path(ENV['RGSS_DEBUG_AGENT'].to_s))

    @breakpoints = {}          # { 'scripts/main.rb' => { 10 => nil | 'cond' } }
    @break_on_exception = false
    @step_mode = :none         # :none | :step_in | :next | :step_out
    @step_depth = 0
    @pause_requested = false
    @stop_on_entry = false
    @config_done = false
    @poll_tick = 0
    @last_poll = Time.now.to_f

    @paused_binding = nil
    @paused_depth = 0
    @var_refs = {}
    @next_var_ref = DYNAMIC_REF_START

    port = ENV['RGSS_DEBUG_PORT'].to_i
    return if port <= 0

    @transport = TcpTransport.new(port)
    @connected = true

    @transport.send_msg({
      'type' => 'hello',
      'token' => ENV['RGSS_DEBUG_TOKEN'].to_s,
      'ruby_version' => RUBY_VERSION.to_s,
      'mkxp' => !!(defined?($MKXP) && $MKXP)
    })

    # Wait for initial setBreakpoints + setExceptionBreakpoints + configDone
    deadline = Time.now.to_f + HANDSHAKE_TIMEOUT_SEC
    while !@config_done && @connected && !@transport.closed? && Time.now.to_f < deadline
      msg = @transport.read_msg_blocking(0.1)
      handle_command(msg) if msg
    end

    @pause_requested = true if @stop_on_entry
    install_tracers
  rescue StandardError
    @connected = false
  ensure
    @in_agent = false
  end

  def self.stop
    @connected = false
    uninstall_tracers
    clear_var_refs
    @transport.close if @transport
    @transport = nil
  end

  #----------------------------------------------------------------------------
  # * TracePoint Setup
  #----------------------------------------------------------------------------
  def self.install_tracers
    return unless @connected

    @tp_line = TracePoint.new(:line) do |tp|
      next if @in_agent || !@connected
      on_line_event(tp)
    end
    @tp_line.enable

    @tp_raise = TracePoint.new(:raise) do |tp|
      next if @in_agent || !@connected || !@break_on_exception
      on_raise_event(tp)
    end
    @tp_raise.enable if @break_on_exception
  end

  def self.uninstall_tracers
    if @tp_line
      @tp_line.disable
      @tp_line = nil
    end
    if @tp_raise
      @tp_raise.disable
      @tp_raise = nil
    end
  rescue StandardError
    nil
  end

  def self.sync_exception_tracer
    return unless @tp_raise
    if @break_on_exception
      @tp_raise.enable unless @tp_raise.enabled?
    else
      @tp_raise.disable if @tp_raise.enabled?
    end
  end

  #----------------------------------------------------------------------------
  # * Event Handlers
  #----------------------------------------------------------------------------
  def self.on_line_event(tp)
    @in_agent = true
    begin
      @poll_tick += 1
      if (@poll_tick & POLL_LINE_MASK) == 0
        now = Time.now.to_f
        if now - @last_poll >= POLL_INTERVAL_SEC
          @last_poll = now
          drain_pending_commands
          return unless @connected
        end
      end

      file = tp.path
      line = tp.lineno
      return unless file && line && line > 0

      key = normalize_key(file)
      return if internal_file?(key, file)

      stop_reason = nil
      if @pause_requested
        @pause_requested = false
        stop_reason = @stop_on_entry ? 'entry' : 'pause'
        @stop_on_entry = false
      elsif @step_mode == :step_in
        stop_reason = 'step'
      elsif @step_mode == :next
        depth = caller_locations.size
        stop_reason = 'step' if depth <= @step_depth
      elsif @step_mode == :step_out
        depth = caller_locations.size
        stop_reason = 'step' if depth < @step_depth
      end

      if stop_reason.nil?
        file_bps = @breakpoints[key]
        if file_bps && file_bps.key?(line)
          cond = file_bps[line]
          if cond.nil? || cond.empty? || eval_condition(cond, tp.binding)
            stop_reason = 'breakpoint'
          end
        end
      end

      if stop_reason
        pause_at(stop_reason, file, line, tp.binding, caller_locations.size)
      end
    ensure
      @in_agent = false
    end
  end

  def self.on_raise_event(tp)
    @in_agent = true
    begin
      exc = tp.raised_exception
      return unless exc.is_a?(StandardError)
      return if defined?(ScriptLoader::ResetLoader) && exc.is_a?(ScriptLoader::ResetLoader)
      return if defined?(RGSSReset) && exc.is_a?(RGSSReset)

      file = tp.path
      line = tp.lineno
      return unless file && line && line > 0
      key = normalize_key(file)
      return if internal_file?(key, file)

      exc_name = safe_class_name(exc)
      exc_msg = begin
        exc.message.to_s
      rescue StandardError
        ''
      end
      desc = exc_msg.empty? ? exc_name : "#{exc_name}: #{exc_msg}"
      pause_at('exception', file, line, tp.binding, caller_locations.size, exc_name, desc)
    ensure
      @in_agent = false
    end
  end

  def self.pause_at(reason, file, line, bnd, depth, text = nil, description = nil)
    @step_mode = :none
    @paused_binding = bnd
    @paused_depth = depth
    clear_var_refs

    payload = {
      'type' => 'stopped',
      'reason' => reason,
      'frames' => build_stack_frames(file, line)
    }
    payload['text'] = text if text
    payload['description'] = description if description
    @transport.send_msg(payload)

    enter_pause_loop
  end

  def self.enter_pause_loop
    while @connected && !@transport.closed?
      msg = @transport.read_msg_blocking(0.25)
      next unless msg
      action = handle_command(msg)
      break if action == :resume
    end
    @paused_binding = nil
    clear_var_refs
  end

  def self.drain_pending_commands
    while @connected && !@transport.closed?
      msg = @transport.poll_msg
      break unless msg
      handle_command(msg)
    end
  end

  def self.eval_condition(cond, bnd)
    !!eval(cond, bnd)
  rescue StandardError => e
    @transport.send_msg({
      'type' => 'output',
      'category' => 'stderr',
      'text' => "[RGSS Debugger] Breakpoint condition error (#{cond}): #{e.class}: #{e.message}\\n"
    })
    false
  end

  #----------------------------------------------------------------------------
  # * Command Dispatch
  #----------------------------------------------------------------------------
  def self.handle_command(msg)
    return nil unless msg.is_a?(Hash)
    case msg['cmd']
    when 'setBreakpoints'
      file_key = msg['file'].to_s.downcase
      bps = msg['breakpoints']
      if bps.is_a?(Array) && !bps.empty?
        line_map = {}
        bps.each do |bp|
          next unless bp.is_a?(Hash)
          ln = bp['line'].to_i
          next if ln <= 0
          cond = bp['condition']
          line_map[ln] = (cond.is_a?(String) && !cond.strip.empty?) ? cond.strip : nil
        end
        if line_map.empty?
          @breakpoints.delete(file_key)
        else
          @breakpoints[file_key] = line_map
        end
      else
        @breakpoints.delete(file_key)
      end
      nil

    when 'setExceptionBreakpoints'
      @break_on_exception = (msg['enabled'] == true)
      sync_exception_tracer
      nil

    when 'configDone'
      @stop_on_entry = (msg['stop_on_entry'] == true)
      @config_done = true
      nil

    when 'continue'
      @step_mode = :none
      :resume

    when 'stepIn'
      @step_mode = :step_in
      :resume

    when 'next'
      @step_mode = :next
      @step_depth = @paused_depth
      :resume

    when 'stepOut'
      @step_mode = :step_out
      @step_depth = @paused_depth
      :resume

    when 'pause'
      @pause_requested = true
      nil

    when 'variables'
      handle_variables(
        msg['req_id'],
        msg['ref'].to_i,
        msg['start'] ? msg['start'].to_i : 0,
        msg['count'] ? msg['count'].to_i : 0
      )
      nil

    when 'evaluate'
      handle_evaluate(msg['req_id'], msg['expr'].to_s)
      nil

    when 'disconnect'
      stop
      :resume
    else
      nil
    end
  end

  #----------------------------------------------------------------------------
  # * Variable Inspection, Formatting & Expansion
  #----------------------------------------------------------------------------
  def self.clear_var_refs
    @var_refs.clear
    @next_var_ref = DYNAMIC_REF_START
  end

  def self.register_var_ref(obj)
    id = @next_var_ref
    @next_var_ref += 1
    @var_refs[id] = obj
    id
  end

  def self.handle_variables(req_id, ref, start_idx, count)
    vars = []
    if @paused_binding
      case ref
      when SCOPE_LOCALS
        @paused_binding.local_variables.sort.each do |name|
          val = begin
            @paused_binding.local_variable_get(name)
          rescue StandardError => e
            "<error: #{e.message}>"
          end
          vars << serialize_var(name.to_s, val)
        end

      when SCOPE_SELF
        slf = @paused_binding.receiver
        vars << serialize_var('self', slf)
        if slf.respond_to?(:instance_variables)
          slf.instance_variables.sort.each do |ivar|
            val = begin
              slf.instance_variable_get(ivar)
            rescue StandardError => e
              "<error: #{e.message}>"
            end
            vars << serialize_var(ivar.to_s, val)
          end
        end

      when SCOPE_GLOBALS
        vars = collect_global_variables

      else
        target = @var_refs[ref]
        vars = expand_object(target, start_idx, count) if target
      end
    end

    @transport.send_msg({
      'type' => 'response',
      'req_id' => req_id,
      'ok' => true,
      'body' => { 'variables' => vars }
    })
  rescue Exception => e
    @transport.send_msg({
      'type' => 'response',
      'req_id' => req_id,
      'ok' => false,
      'error' => "#{e.class}: #{e.message}"
    })
  end

  def self.collect_global_variables
    names = global_variables.map(&:to_s).reject do |name|
      IGNORED_GLOBALS[name] || /^\\$\\d+$/.match?(name)
    end

    # Sort RGSS game/scene/data globals first for quick inspection
    names.sort_by! do |name|
      priority =
        if name.start_with?('$game_') || name == '$scene'
          0
        elsif name.start_with?('$data_')
          1
        elsif name == '$DEBUG' || name == '$TEST' || name == '$BTEST' || name == '$MKXP'
          2
        else
          3
        end
      [priority, name]
    end

    names.map do |name|
      val = begin
        eval(name, TOPLEVEL_BINDING)
      rescue StandardError => e
        "<error: #{e.message}>"
      end
      serialize_var(name, val)
    end
  end

  def self.expand_object(obj, start_idx, count)
    page_count = count > 0 ? count : DEFAULT_PAGE_COUNT
    vars = []

    if obj.is_a?(Array)
      slice_start = start_idx < 0 ? 0 : start_idx
      slice_end = [slice_start + page_count, obj.length].min
      idx = slice_start
      while idx < slice_end
        vars << serialize_var("[#{idx}]", obj[idx])
        idx += 1
      end
      return vars
    end

    if obj.is_a?(Hash)
      entries = obj.to_a
      slice_start = start_idx < 0 ? 0 : start_idx
      slice_end = [slice_start + page_count, entries.length].min
      idx = slice_start
      while idx < slice_end
        k, v = entries[idx]
        vars << serialize_var(format_hash_key(k), v)
        idx += 1
      end
      return vars
    end

    if defined?(Color) && obj.is_a?(Color)
      return [
        serialize_var('red', obj.red),
        serialize_var('green', obj.green),
        serialize_var('blue', obj.blue),
        serialize_var('alpha', obj.alpha)
      ]
    end

    if defined?(Tone) && obj.is_a?(Tone)
      return [
        serialize_var('red', obj.red),
        serialize_var('green', obj.green),
        serialize_var('blue', obj.blue),
        serialize_var('gray', obj.gray)
      ]
    end

    if defined?(Rect) && obj.is_a?(Rect)
      return [
        serialize_var('x', obj.x),
        serialize_var('y', obj.y),
        serialize_var('width', obj.width),
        serialize_var('height', obj.height)
      ]
    end

    if defined?(Table) && obj.is_a?(Table)
      vars << serialize_var('xsize', obj.xsize)
      vars << serialize_var('ysize', obj.ysize)
      vars << serialize_var('zsize', obj.zsize)
      if obj.ysize <= 1 && obj.zsize <= 1
        limit = [obj.xsize, 64].min
        i = 0
        while i < limit
          vars << serialize_var("[#{i}]", obj[i])
          i += 1
        end
      end
      return vars
    end

    if obj.is_a?(Struct)
      obj.members.each do |member|
        vars << serialize_var(member.to_s, obj[member])
      end
      return vars
    end

    if obj.respond_to?(:instance_variables)
      obj.instance_variables.sort.each do |ivar|
        val = begin
          obj.instance_variable_get(ivar)
        rescue StandardError => e
          "<error: #{e.message}>"
        end
        vars << serialize_var(ivar.to_s, val)
      end
    end

    vars
  end

  def self.serialize_var(name, val)
    info = describe_value(val)
    entry = {
      'name' => name.to_s,
      'value' => info['value'],
      'type' => info['type'],
      'ref' => info['ref']
    }
    entry['indexed'] = info['indexed'] if info['indexed']
    entry['named'] = info['named'] if info['named']
    entry
  end

  def self.primitive_value?(val)
    val.nil? || val == true || val == false || val.is_a?(Numeric) || val.is_a?(Symbol) || val.is_a?(String)
  end

  def self.describe_value(val)
    cls = safe_class_name(val)

    if val.nil? || val == true || val == false || val.is_a?(Numeric) || val.is_a?(Symbol)
      return { 'value' => val.inspect, 'type' => cls, 'ref' => 0 }
    end

    if val.is_a?(String)
      preview = val.inspect
      if preview.length > MAX_STRING_PREVIEW
        preview = preview[0, MAX_STRING_PREVIEW] + "...\\\" (len #{val.length})"
      end
      return { 'value' => preview, 'type' => cls, 'ref' => 0 }
    end

    if val.is_a?(Array)
      if val.empty?
        return { 'value' => '[]', 'type' => cls, 'ref' => 0 }
      end
      summary =
        if val.length <= MAX_INLINE_ARRAY && val.all? { |el| primitive_value?(el) }
          inline = val.inspect
          inline.length <= MAX_OBJECT_PREVIEW ? inline : "Array (#{val.length})"
        else
          "Array (#{val.length})"
        end
      return {
        'value' => summary,
        'type' => cls,
        'ref' => register_var_ref(val),
        'indexed' => val.length
      }
    end

    if val.is_a?(Hash)
      if val.empty?
        return { 'value' => '{}', 'type' => cls, 'ref' => 0 }
      end
      return {
        'value' => "Hash (#{val.size})",
        'type' => cls,
        'ref' => register_var_ref(val),
        'named' => val.size
      }
    end

    if defined?(Color) && val.is_a?(Color)
      return {
        'value' => format('Color(%g, %g, %g, %g)', val.red, val.green, val.blue, val.alpha),
        'type' => cls,
        'ref' => register_var_ref(val),
        'named' => 4
      }
    end

    if defined?(Tone) && val.is_a?(Tone)
      return {
        'value' => format('Tone(%g, %g, %g, %g)', val.red, val.green, val.blue, val.gray),
        'type' => cls,
        'ref' => register_var_ref(val),
        'named' => 4
      }
    end

    if defined?(Rect) && val.is_a?(Rect)
      return {
        'value' => "Rect(x=#{val.x}, y=#{val.y}, w=#{val.width}, h=#{val.height})",
        'type' => cls,
        'ref' => register_var_ref(val),
        'named' => 4
      }
    end

    if defined?(Table) && val.is_a?(Table)
      dims =
        if val.zsize > 1
          "#{val.xsize}x#{val.ysize}x#{val.zsize}"
        elsif val.ysize > 1
          "#{val.xsize}x#{val.ysize}"
        else
          val.xsize.to_s
        end
      return {
        'value' => "Table(#{dims})",
        'type' => cls,
        'ref' => register_var_ref(val),
        'named' => 3
      }
    end

    if val.is_a?(Struct)
      return {
        'value' => "#<#{cls}>",
        'type' => cls,
        'ref' => register_var_ref(val),
        'named' => val.members.size
      }
    end

    if val.respond_to?(:instance_variables)
      ivars = val.instance_variables
      if !ivars.empty?
        return {
          'value' => "#<#{cls}>",
          'type' => cls,
          'ref' => register_var_ref(val),
          'named' => ivars.size
        }
      end
    end

    { 'value' => safe_short_inspect(val, cls), 'type' => cls, 'ref' => 0 }
  end

  def self.format_hash_key(key)
    if key.is_a?(Symbol)
      ":#{key}"
    elsif key.is_a?(String)
      key.inspect
    else
      key.to_s
    end
  rescue StandardError
    '<key>'
  end

  def self.handle_evaluate(req_id, expr)
    if @paused_binding.nil?
      @transport.send_msg({
        'type' => 'response',
        'req_id' => req_id,
        'ok' => false,
        'error' => 'not available'
      })
      return
    end

    result = eval(expr, @paused_binding)
    info = describe_value(result)
    body = {
      'result' => info['value'],
      'type' => info['type'],
      'ref' => info['ref']
    }
    body['indexed'] = info['indexed'] if info['indexed']
    body['named'] = info['named'] if info['named']

    @transport.send_msg({
      'type' => 'response',
      'req_id' => req_id,
      'ok' => true,
      'body' => body
    })
  rescue Exception => e
    @transport.send_msg({
      'type' => 'response',
      'req_id' => req_id,
      'ok' => false,
      'error' => "#{e.class}: #{e.message}"
    })
  end

  def self.safe_class_name(obj)
    obj.class.name.to_s
  rescue StandardError
    'Object'
  end

  def self.safe_short_inspect(obj, cls)
    str = obj.inspect.to_s
    if str.length > MAX_OBJECT_PREVIEW
      "#<#{cls}>"
    else
      str
    end
  rescue StandardError
    "#<#{cls}>"
  end

  #----------------------------------------------------------------------------
  # * Path Normalization & Stack Frames
  #----------------------------------------------------------------------------
  def self.normalize_slashes(p)
    p.to_s.gsub('\\\\', '/')
  end

  def self.normalize_key(raw_path)
    p = normalize_slashes(raw_path)
    p_down = p.downcase
    if p_down.start_with?(@root_prefix)
      p_down[@root_prefix.length..]
    elsif p_down.start_with?('./')
      p_down[2..]
    else
      p_down
    end
  end

  def self.to_relative_display(raw_path)
    p = normalize_slashes(raw_path)
    p_down = p.downcase
    if p_down.start_with?(@root_prefix)
      p[@root_prefix.length..]
    elsif p.start_with?('./')
      p[2..]
    else
      p
    end
  end

  def self.internal_file?(key, raw_path)
    return true if key == @agent_key
    return true if raw_path.nil? || raw_path.empty?
    return true if raw_path.start_with?('<')
    return true if raw_path == '(eval)'
    return true if raw_path.include?('RGSS Script Editor Loader')
    return true if raw_path.start_with?('Section')
    return true if raw_path.start_with?('{')
    false
  end

  def self.build_stack_frames(top_file, top_line)
    frames = []
    top_key = normalize_key(top_file)

    caller_locations.each do |loc|
      f = loc.absolute_path || loc.path
      next unless f
      k = normalize_key(f)
      next if internal_file?(k, f)

      fn = loc.label || '<main>'
      if frames.empty? && k == top_key
        frames << {
          'id' => 0,
          'name' => fn,
          'file' => to_relative_display(top_file),
          'line' => top_line
        }
        next
      end

      if frames.empty?
        frames << {
          'id' => 0,
          'name' => '<main>',
          'file' => to_relative_display(top_file),
          'line' => top_line
        }
      end

      frames << {
        'id' => frames.size,
        'name' => fn,
        'file' => to_relative_display(f),
        'line' => loc.lineno
      }
      break if frames.size >= MAX_STACK_FRAMES
    end

    if frames.empty?
      frames << {
        'id' => 0,
        'name' => '<main>',
        'file' => to_relative_display(top_file),
        'line' => top_line
      }
    end

    frames
  end
end
`;
}
